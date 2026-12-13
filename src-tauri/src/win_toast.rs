//! WebSocket 新通知 → Windows 通知中心（WinRT toast）。
//!
//! 触发点只有 `notify_ws` 的 `notify` 帧：页面加载、切页、重连补偿时前端自己拉取的
//! 未读列表都不经过这里，所以「打开应用才看到的那批通知」不会被补弹成桌面 toast，
//! 这条规则由代码结构保证，前端不需要再判断来源。
//!
//! WinRT toast 有两条硬约束，决定了下面的实现形态：
//! - `Toast` 是 `!Send`：不能跨线程传递，渲染与 `show()` 必须收在同一条线程；
//! - WinRT 调用要求线程已初始化 COM：工作线程启动时 `CoInitializeEx(COINIT_APARTMENTTHREADED)`。
//!
//! 归属（AppUserModelID）取 `tauri.conf.json` 的 `identifier`：启动时从 AppHandle 读出来，
//! 和 NSIS 写进开始菜单快捷方式的 AUMID 是同源，不在这里硬编码第二个值。再在 HKCU 登记
//! DisplayName / IconUri，让未安装的 `tauri dev` 构建（或被删掉快捷方式的机器）也能以本应用
//! 名义弹出、并带上应用图标，而不是被 Windows 记成 PowerShell。
//!
//! 图标没有随 `bundle.resources` 打包，安装目录里也没有可引用的图片，而 WinRT 只认文件路径，
//! 所以启动时把 `icons/128x128.png`（编进二进制）落一份到配置目录，供注册表与 toast XML 共用。

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::Value;
use tauri_winrt_notification::{IconCrop, Toast};

/// 通知中心、「通知和操作」设置里显示的来源名。
const APP_DISPLAY_NAME: &str = "SFMMM";
/// 图标直接编进二进制：`bundle.resources` 是空的，安装目录里没有可引用的图片，
/// 而 WinRT 的 `IconUri` 和 toast 图片都只认文件路径，只能启动时落一份到磁盘。
const TOAST_ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");
/// 落盘后的文件名（放在应用配置目录，和日志/数据库同一处）。
const TOAST_ICON_FILE: &str = "win-toast.png";

/// 同一 scope 两条 toast 的最小间隔：一次评论风暴只打扰一次。
/// 列表与未读数仍是权威数据源，被合并掉的中间事件不会丢。
const SCOPE_INTERVAL: Duration = Duration::from_secs(3);
/// 时效窗口：只弹 5 分钟内的事件。服务端将来若在重连时补发旧事件，不会炸出一串旧 toast。
const FRESH_WINDOW_MS: u64 = 5 * 60 * 1000;
/// 待发队列上限：show 慢于事件到达时丢新事件，而不是无限堆积。
const MAX_PENDING: usize = 4;
/// 单行文案长度上限：过长会被系统截断，且两条叠在一起像刷屏。
const MAX_TEXT_CHARS: usize = 160;
/// 文案缺失时的兜底正文（正常不会用到：前端总把整套文案送过来）。
const FALLBACK_BODY: &str = "";

/// 前端同步过来的配置：开关 + 当前语言下的全部文案。
/// 语言只在 JS 侧存在，Rust 不翻译，只按固定键取已翻好的句子。
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WinToastConfig {
    enabled: bool,
    texts: HashMap<String, String>,
}

struct ToastJob {
    title: String,
    body: String,
}

static CONFIG: OnceLock<Mutex<WinToastConfig>> = OnceLock::new();
static SENDER: OnceLock<Sender<ToastJob>> = OnceLock::new();
static PENDING: AtomicUsize = AtomicUsize::new(0);
static THROTTLE: OnceLock<Mutex<HashMap<&'static str, Instant>>> = OnceLock::new();

/// 启动时调用一次：登记 AUMID 并拉起 toast 工作线程。
///
/// AUMID 从配置的 `identifier` 读，不在这里写死：它一旦和安装器/快捷方式里的值不一致，
/// toast 会静默改由系统默认身份弹出，是最难查的一类问题。
pub fn init(app: &tauri::AppHandle) {
    let aumid = app.config().identifier.clone();
    let icon = ensure_toast_icon(app);
    ensure_aumid_registered(&aumid, icon.as_deref());

    let (tx, rx) = mpsc::channel::<ToastJob>();
    let worker = std::thread::Builder::new()
        .name("win-toast".to_string())
        .spawn(move || {
            init_com_apartment();
            while let Ok(job) = rx.recv() {
                if let Err(e) = show_toast(&aumid, icon.as_deref(), &job) {
                    log::warn!("[win_toast] 发送失败: {e}");
                }
                PENDING.fetch_sub(1, Ordering::Relaxed);
            }
        });
    match worker {
        Ok(_) => {
            let _ = SENDER.set(tx);
        }
        Err(e) => log::warn!("[win_toast] 工作线程启动失败，桌面通知不可用: {e}"),
    }
}

/// 前端把开关与文案同步过来。命令本身不落库：开关值由前端存 `config` 表，
/// 这里只保留进程内快照（Rust 启动阶段没有语言信息，只能等前端挂载后送进来）。
#[tauri::command]
pub fn win_toast_configure(config: WinToastConfig) {
    *config_guard() = config;
}

/// 开发期「发送测试通知」按钮：不受开关限制，用户先确认能弹出，再决定是否长期开启。
/// 失败要带回错误：按钮点了没动静是最难排查的形态。
#[tauri::command]
pub fn win_toast_test() -> Result<(), String> {
    let job = {
        let cfg = config_guard();
        ToastJob {
            title: text_or(&cfg.texts, "testTitle", APP_DISPLAY_NAME),
            body: text_or(&cfg.texts, "testBody", FALLBACK_BODY),
        }
    };
    enqueue(job)
}

/// WS 收到 `notify` 帧时调用：过滤掉不该打扰用户的事件，其余排队弹 toast。
pub fn maybe_show(payload: &Value) {
    let reason = payload.get("reason").and_then(Value::as_str).unwrap_or("");
    let scope = payload.get("scope").and_then(Value::as_str).unwrap_or("");
    let entity = payload.get("entity").and_then(Value::as_str).unwrap_or("");

    // 公告是广播、read_sync 是「已读回执」：都不是给用户看的新消息。
    if reason.is_empty() || scope == "announcements" || reason == "read_sync" {
        return;
    }
    if !enabled() {
        return;
    }
    if !is_fresh(payload.get("ts"), now_ms()) {
        log::debug!("[win_toast] 丢弃过期事件: {scope}/{reason}");
        return;
    }
    if !allow_scope(scope) {
        log::debug!("[win_toast] 节流跳过: {scope}/{reason}");
        return;
    }

    let job = {
        let cfg = config_guard();
        let (title_key, body_key) = copy_keys(scope, reason, entity);
        let mut title = text_or(&cfg.texts, title_key, "");
        let mut body = text_or(&cfg.texts, body_key, "");
        // 某个键在当前语言里缺失（或翻译为空）时退回通用文案，而不是弹一条只有标题的 toast
        if title.is_empty() || body.is_empty() {
            title = text_or(&cfg.texts, "genericTitle", APP_DISPLAY_NAME);
            body = text_or(&cfg.texts, "genericBody", FALLBACK_BODY);
        }
        ToastJob { title, body }
    };
    if let Err(e) = enqueue(job) {
        log::debug!("[win_toast] 未能排队: {e}");
    }
}

fn config_guard() -> MutexGuard<'static, WinToastConfig> {
    CONFIG
        .get_or_init(|| Mutex::new(WinToastConfig::default()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn enabled() -> bool {
    config_guard().enabled
}

/// 取一条文案：缺键或空串时用兜底值，并统一裁剪长度。
fn text_or(texts: &HashMap<String, String>, key: &str, fallback: &str) -> String {
    match texts.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(v) => clamp_text(v),
        None => clamp_text(fallback),
    }
}

fn clamp_text(text: &str) -> String {
    if text.chars().count() <= MAX_TEXT_CHARS {
        return text.to_string();
    }
    text.chars().take(MAX_TEXT_CHARS).collect()
}

/// 事件 → 文案键。键固定，前端按同一张表把 i18n 文案一起送过来。
fn copy_keys(scope: &str, reason: &str, entity: &str) -> (&'static str, &'static str) {
    match (scope, reason, entity) {
        ("notifications", "new_comment", "discussion") => {
            ("discussionCommentTitle", "discussionCommentBody")
        }
        ("notifications", "new_comment", _) => ("commentTitle", "commentBody"),
        ("notifications", "new_reply", "discussion") => {
            ("discussionReplyTitle", "discussionReplyBody")
        }
        ("notifications", "new_reply", _) => ("replyTitle", "replyBody"),
        ("applications", "application_submitted", _) => ("appSubmittedTitle", "appSubmittedBody"),
        ("applications", "application_handled", _) => ("appHandledTitle", "appHandledBody"),
        ("messages", "new_message", _) => ("messageTitle", "messageBody"),
        // 服务端以后加新类型时先弹通用文案，不至于静默消失
        _ => ("genericTitle", "genericBody"),
    }
}

/// 只弹足够新的事件。`ts` 缺失时当作新事件；服务端时钟略快也不丢。
fn is_fresh(ts: Option<&Value>, now: u64) -> bool {
    let Some(ts) = ts.and_then(Value::as_u64) else {
        return true;
    };
    if ts >= now {
        return true;
    }
    now - ts <= FRESH_WINDOW_MS
}

fn allow_scope(scope: &str) -> bool {
    let key: &'static str = match scope {
        "notifications" => "notifications",
        "applications" => "applications",
        "messages" => "messages",
        _ => "other",
    };
    let mut map = THROTTLE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    throttle_allows(&mut map, key, Instant::now())
}

fn throttle_allows(
    map: &mut HashMap<&'static str, Instant>,
    key: &'static str,
    now: Instant,
) -> bool {
    match map.get(key) {
        Some(prev) if now.duration_since(*prev) < SCOPE_INTERVAL => false,
        _ => {
            map.insert(key, now);
            true
        }
    }
}

fn enqueue(job: ToastJob) -> Result<(), String> {
    let Some(tx) = SENDER.get() else {
        return Err("toast 工作线程未启动".to_string());
    };
    if PENDING.load(Ordering::Relaxed) >= MAX_PENDING {
        return Err("待发队列已满".to_string());
    }
    PENDING.fetch_add(1, Ordering::Relaxed);
    if tx.send(job).is_err() {
        PENDING.fetch_sub(1, Ordering::Relaxed);
        log::warn!("[win_toast] toast 工作线程已退出");
        return Err("toast 工作线程已退出".to_string());
    }
    Ok(())
}

/// 工作线程入口：先初始化 COM apartment，再逐条 show。
fn init_com_apartment() {
    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, co_init: u32) -> i32;
    }
    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    // 新线程默认未初始化 COM；返回 RPC_E_CHANGED_MODE 说明已被初始化成别的模式，
    // 此时 WinRT 仍可用，忽略返回值即可。
    unsafe {
        let _ = CoInitializeEx(std::ptr::null_mut(), COINIT_APARTMENTTHREADED);
    }
}

fn show_toast(aumid: &str, icon: Option<&Path>, job: &ToastJob) -> Result<(), String> {
    let mut toast = Toast::new(aumid).title(&job.title);
    if let Some(icon) = icon {
        // 左上角的图标。crate 会自己拼 `file:///`，所以这里只把路径转成 URI 安全的写法：
        // 路径里的空格、中文用户目录不编码的话，图片会被静默忽略（toast 照常弹出，只是没图）。
        toast = toast.icon(&file_uri_path(icon), IconCrop::Square, &job.title);
    }
    if !job.body.is_empty() {
        toast = toast.text1(&job.body);
    }
    toast.show().map_err(|e| e.to_string())
}

/// 本地路径 → `file:///` 之后那一段：反斜杠改正斜杠，保留 URI 允许的字符，
/// 其余（空格、中文、括号等）按 UTF-8 逐字节百分号编码。
fn file_uri_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let mut out = String::with_capacity(raw.len() + 16);
    for ch in raw.chars() {
        match ch {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '/' | ':' | '-' | '_' | '.' | '~' => out.push(ch),
            '\\' => out.push('/'),
            _ => {
                let mut buf = [0u8; 4];
                for b in ch.encode_utf8(&mut buf).as_bytes() {
                    out.push('%');
                    out.push_str(&format!("{b:02X}"));
                }
            }
        }
    }
    PathBuf::from(out)
}

/// 把内置的 PNG 落一份到配置目录（内容一致就不重写），返回可给 WinRT 用的路径。
fn ensure_toast_icon(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;

    let dir = match app.path().app_config_dir() {
        Ok(dir) => dir,
        Err(e) => {
            log::warn!("[win_toast] 取配置目录失败，通知图标不可用: {e}");
            return None;
        }
    };
    let path = dir.join(TOAST_ICON_FILE);
    if matches!(std::fs::read(&path), Ok(bytes) if bytes.as_slice() == TOAST_ICON_PNG) {
        return Some(path);
    }
    if let Err(e) = std::fs::create_dir_all(&dir) {
        log::warn!("[win_toast] 创建配置目录失败，通知图标不可用: {e}");
        return None;
    }
    match std::fs::write(&path, TOAST_ICON_PNG) {
        Ok(_) => {
            log::info!("[win_toast] 已写入通知图标: {}", path.display());
            Some(path)
        }
        Err(e) => {
            log::warn!("[win_toast] 写通知图标失败，图标不可用: {e}");
            None
        }
    }
}

/// 在 HKCU 登记 AUMID 的显示名与图标。Windows 10 1903+ 允许非打包应用这样注册，
/// 不依赖开始菜单快捷方式；重复执行是幂等的，值一致时不重复写。
/// `IconUri` 是纯路径（不是 URI），注册后 toast 和「通知」设置页都会显示应用图标。
fn ensure_aumid_registered(aumid: &str, icon: Option<&Path>) {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let path = format!(r"Software\Classes\AppUserModelId\{aumid}");
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = match hkcu.create_subkey(&path) {
        Ok(pair) => pair,
        Err(e) => {
            log::warn!("[win_toast] 登记 AUMID 失败（桌面通知可能被系统丢弃）: {e}");
            return;
        }
    };

    // 值没变就不写：每次启动都改注册表会让系统重排通知来源
    let mut values: Vec<(&str, String)> = vec![
        ("DisplayName", APP_DISPLAY_NAME.to_string()),
        // 0 = 透明底，图标按原图 alpha 叠在系统卡片上
        ("IconBackgroundColor", "0".to_string()),
    ];
    if let Some(icon) = icon {
        values.push(("IconUri", icon.display().to_string()));
    }

    for (name, value) in values {
        let current: Option<String> = key.get_value(name).ok();
        if current.as_deref() == Some(value.as_str()) {
            continue;
        }
        if let Err(e) = key.set_value(name, &value) {
            log::warn!("[win_toast] 写入 AUMID 的 {name} 失败: {e}");
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_known_reasons_to_copy_keys() {
        assert_eq!(
            copy_keys("notifications", "new_comment", "mod"),
            ("commentTitle", "commentBody")
        );
        assert_eq!(
            copy_keys("notifications", "new_reply", "discussion"),
            ("discussionReplyTitle", "discussionReplyBody")
        );
        assert_eq!(
            copy_keys("applications", "application_handled", ""),
            ("appHandledTitle", "appHandledBody")
        );
        assert_eq!(
            copy_keys("messages", "new_message", ""),
            ("messageTitle", "messageBody")
        );
        // 未知 reason（服务端以后加类型）走通用文案，而不是静默
        assert_eq!(
            copy_keys("notifications", "new_rating", "mod"),
            ("genericTitle", "genericBody")
        );
    }

    #[test]
    fn drops_stale_events_but_keeps_missing_or_future_ts() {
        let now = 1_700_000_000_000u64;
        assert!(is_fresh(None, now));
        assert!(is_fresh(Some(&json!(now - 1000)), now));
        assert!(is_fresh(Some(&json!(now - FRESH_WINDOW_MS)), now));
        assert!(!is_fresh(Some(&json!(now - FRESH_WINDOW_MS - 1)), now));
        // 服务端时钟比本机快：不因此丢事件
        assert!(is_fresh(Some(&json!(now + 60_000)), now));
        // 非数字 ts 无法判断新旧，按新事件处理
        assert!(is_fresh(Some(&json!("oops")), now));
    }

    #[test]
    fn throttles_per_scope_only() {
        let mut map = HashMap::new();
        let t0 = Instant::now();
        assert!(throttle_allows(&mut map, "notifications", t0));
        assert!(!throttle_allows(
            &mut map,
            "notifications",
            t0 + Duration::from_millis(500)
        ));
        // 不同 scope 各自计时
        assert!(throttle_allows(
            &mut map,
            "messages",
            t0 + Duration::from_millis(500)
        ));
        assert!(throttle_allows(
            &mut map,
            "notifications",
            t0 + SCOPE_INTERVAL
        ));
    }

    #[test]
    fn clamps_long_text_by_chars_not_bytes() {
        let text = "通".repeat(MAX_TEXT_CHARS + 10);
        assert_eq!(clamp_text(&text).chars().count(), MAX_TEXT_CHARS);
        assert_eq!(clamp_text("短文案"), "短文案");
    }

    #[test]
    fn builds_toast_icon_uri_from_windows_path() {
        let path = Path::new(r"C:\Users\John Doe\图标.png");
        assert_eq!(
            file_uri_path(path).to_string_lossy(),
            "C:/Users/John%20Doe/%E5%9B%BE%E6%A0%87.png"
        );
    }

    #[test]
    fn config_deserializes_from_frontend_shape() {
        let cfg: WinToastConfig = serde_json::from_value(json!({
            "enabled": true,
            "texts": { "commentTitle": "新的评论", "commentBody": "你关注的模组有新评论" }
        }))
        .expect("config");
        assert!(cfg.enabled);
        assert_eq!(
            cfg.texts.get("commentTitle").map(String::as_str),
            Some("新的评论")
        );
    }
}
