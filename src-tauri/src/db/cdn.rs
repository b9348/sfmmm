//! 图床资源多线路：主域名（IMGBED_URL）+ 备用域名（IMGBED_MIRROR_URL / IMGBED_LINE3_URL，
//! 逗号分隔），所有域名指向同一个 R2 桶，只有域名不同。
//!
//! 数据库与前端展示里的 URL 一律保持原始域名（不迁移存量数据），
//! 在消费点（下载/上传/删除/前端图片渲染）运行时改写 host。
//! 启动时后台测速决定 auto 模式的走向；用户可在设置页手动强制某条线路。

use serde::Serialize;
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};

/// 单线路测速超时：被拦的域名会一直挂到超时。
const PROBE_TIMEOUT: Duration = Duration::from_millis(3000);
/// 测速用的探针路径：小文件且必定存在。
const PROBE_PATH: &str = "/file/sfm/installer/latest.json";

#[derive(Clone, Default)]
struct CdnState {
    /// 线路模式："auto" 或用户固定的线路基址
    mode: Option<String>,
    /// 当前生效线路基址
    active: Option<String>,
    /// 测速结论（与 mode 无关，供 auto 模式引用）
    probe_best: Option<String>,
    /// 测速延迟（毫秒），按基址
    latency: Vec<(String, Option<u64>)>,
}

static CDN: OnceLock<RwLock<CdnState>> = OnceLock::new();
/// 测速完成信号：cdn_status 等待它，保证前端启动初期拿到的是测速后的结论。
static PROBE_DONE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();

fn state() -> &'static RwLock<CdnState> {
    CDN.get_or_init(|| RwLock::new(CdnState::default()))
}

fn clean_base(raw: &str) -> Option<String> {
    let t = raw.trim().trim_end_matches('/');
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn env_value(name: &str, builtin: Option<&'static str>) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| builtin.map(str::to_string))
}

fn split_bases(raw: &str) -> Vec<String> {
    raw.split(',').filter_map(clean_base).collect()
}

fn push_unique(list: &mut Vec<String>, base: String) {
    if !list.iter().any(|existing| existing == &base) {
        list.push(base);
    }
}

/// 已配置的线路基址：主域名 → 备用域名（逗号分隔，按配置顺序），去重保序。
pub fn configured_lines() -> Vec<String> {
    let mut out = Vec::new();
    if let Some(raw) = env_value("IMGBED_URL", option_env!("IMGBED_URL")) {
        for base in split_bases(&raw) {
            push_unique(&mut out, base);
        }
    }
    for (name, builtin) in [
        ("IMGBED_MIRROR_URL", option_env!("IMGBED_MIRROR_URL")),
        ("IMGBED_LINE3_URL", option_env!("IMGBED_LINE3_URL")),
    ] {
        if let Some(raw) = env_value(name, builtin) {
            for base in split_bases(&raw) {
                push_unique(&mut out, base);
            }
        }
    }
    out
}

fn host_of(base: &str) -> Option<String> {
    reqwest::Url::parse(base).ok()?.host_str().map(str::to_string)
}

pub fn primary_host() -> Option<String> {
    configured_lines().into_iter().next().and_then(|b| host_of(&b))
}

fn active_base() -> Option<String> {
    let lines = configured_lines();
    let active = state().read().ok().and_then(|s| s.active.clone());
    match active {
        Some(base) if lines.iter().any(|l| l == &base) => Some(base),
        _ => lines.into_iter().next(),
    }
}

fn active_host() -> Option<String> {
    active_base().as_deref().and_then(host_of)
}

pub fn current_mode() -> String {
    state()
        .read()
        .ok()
        .and_then(|s| s.mode.clone())
        .unwrap_or_else(|| "auto".to_string())
}

fn set_active(base: &str, mode: &str) {
    if let Ok(mut state) = state().write() {
        state.active = Some(base.to_string());
        state.mode = Some(mode.to_string());
    }
}

/// 旧版本配置里存的是 primary / mirror / line2 / line3，按索引映射到当前线路列表。
fn resolve_legacy(value: &str, lines: &[String]) -> Option<String> {
    let index = match value {
        "primary" => 0,
        "mirror" | "line2" => 1,
        "line3" => 2,
        _ => return None,
    };
    lines.get(index).cloned()
}

/// 手动切换线路模式；目标线路未配置时返回 Err（前端回滚 UI）。
pub fn set_mode(mode: &str) -> Result<(), String> {
    let value = mode.trim();
    let lines = configured_lines();
    if lines.is_empty() {
        return Err("未配置图床域名（IMGBED_URL）".to_string());
    }
    let (base, source) = if value.is_empty() || value == "auto" {
        let best = state()
            .read()
            .ok()
            .and_then(|s| s.probe_best.clone())
            .filter(|best| lines.iter().any(|l| l == best));
        (best.unwrap_or_else(|| lines[0].clone()), "auto".to_string())
    } else if let Some(base) = resolve_legacy(value, &lines) {
        (base, value.to_string())
    } else if lines.iter().any(|l| l == value) {
        (value.to_string(), value.to_string())
    } else {
        return Err(format!("未配置该线路: {value}"));
    };
    set_active(&base, &source);
    log::info!(
        "[CDN] 线路模式切换为 {}，生效域名: {}",
        current_mode(),
        host_of(&base).unwrap_or_default()
    );
    Ok(())
}

/// 启动测速：HEAD 各线路的 latest.json，3 秒超时，最快者（仅统计成功者）胜出。
/// 只有一条线路时无需测速。
pub async fn probe() {
    let lines = configured_lines();
    if lines.len() <= 1 {
        if let Some(only) = lines.first() {
            set_active(only, "auto");
        }
        PROBE_DONE.set(()).ok();
        return;
    }
    let client = match reqwest::Client::builder()
        .connect_timeout(PROBE_TIMEOUT)
        .timeout(PROBE_TIMEOUT)
        .build() {
        Ok(c) => c,
        Err(e) => {
            log::warn!("[CDN] 测速客户端创建失败: {e}");
            // 必须放行等待者：否则 cdn_status 每次都要空等满 5 秒超时
            PROBE_DONE.set(()).ok();
            return;
        }
    };

    let results: Vec<(String, Option<u64>)> = futures_util::future::join_all(
        lines
            .iter()
            .map(|base| {
                let client = &client;
                async move { (base.clone(), probe_one(client, base).await) }
            }),
    )
    .await;

    let best = results
        .iter()
        .filter_map(|(base, ms)| ms.map(|ms| (base.clone(), ms)))
        .min_by_key(|(_, ms)| *ms)
        .map(|(base, _)| base);

    log::info!(
        "[CDN] 测速结果: {} → {}",
        results
            .iter()
            .map(|(base, ms)| format!(
                "{}={}",
                host_of(base).unwrap_or_else(|| base.clone()),
                ms.map(|v| format!("{v}ms")).unwrap_or_else(|| "不可用".to_string())
            ))
            .collect::<Vec<_>>()
            .join("，"),
        match &best {
            Some(base) => format!("启用 {}", host_of(base).unwrap_or_default()),
            None => "全部失败，保持主域名".to_string(),
        }
    );

    if let Ok(mut state) = state().write() {
        state.probe_best = best.clone();
        state.latency = results;
    }

    if current_mode() != "auto" {
        PROBE_DONE.set(()).ok();
        return; // 用户手动选了线路，测速结果仅供参考
    }
    let primary = configured_lines().into_iter().next().unwrap_or_default();
    set_active(best.as_deref().unwrap_or(&primary), "auto");
    PROBE_DONE.set(()).ok();
}

async fn probe_one(client: &reqwest::Client, base: &str) -> Option<u64> {
    let start = Instant::now();
    let ok = client
        .head(format!("{base}{PROBE_PATH}"))
        .send()
        .await
        .map(|resp| resp.status().is_success())
        .unwrap_or(false);
    ok.then(|| start.elapsed().as_millis() as u64)
}

/// 通用改写：仅当 URL 是主域名且当前生效为备用域名时替换 host，其余原样返回。
pub fn rewrite_url(url: &str) -> String {
    let Some(active_host) = active_host() else {
        return url.to_string();
    };
    let Some(primary_host) = primary_host() else {
        return url.to_string();
    };
    if active_host == primary_host {
        return url.to_string();
    }
    let Ok(mut parsed) = reqwest::Url::parse(url) else {
        return url.to_string();
    };
    if parsed.host_str() != Some(primary_host.as_str()) {
        return url.to_string();
    }
    if parsed.set_host(Some(&active_host)).is_err() {
        return url.to_string();
    }
    parsed.to_string()
}

/// 下载失败回退用：无论当前状态，强制改回主域名（非备用域名的 URL 原样返回）。
pub fn mirror_fallback(url: &str) -> String {
    to_primary(url)
}

/// 上传响应归一化：服务器按请求 host 返回 publicUrl 时统一改回主域名，
/// 保证落库 URL 与存量数据一致（imgbed_file_id_if_ours 的 host 校验依赖这一点）。
pub fn normalize_to_primary(url: &str) -> String {
    to_primary(url)
}

fn to_primary(url: &str) -> String {
    let Some(primary_host) = primary_host() else {
        return url.to_string();
    };
    let alt_hosts: Vec<String> = configured_lines()
        .into_iter()
        .skip(1)
        .filter_map(|base| host_of(&base))
        .collect();
    let Ok(mut parsed) = reqwest::Url::parse(url) else {
        return url.to_string();
    };
    let is_alt = alt_hosts
        .iter()
        .any(|host| parsed.host_str() == Some(host.as_str()));
    if !is_alt {
        return url.to_string();
    }
    let _ = parsed.set_host(Some(&primary_host));
    parsed.to_string()
}

// ── Tauri 命令 ────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdnLineEntry {
    pub base: String,
    pub host: String,
    pub latency_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CdnStatus {
    /// "auto" 或用户固定的线路基址
    pub mode: String,
    /// 当前生效线路基址
    pub active: String,
    pub active_host: String,
    pub primary_host: String,
    pub entries: Vec<CdnLineEntry>,
}

#[tauri::command(rename_all = "snake_case")]
pub async fn cdn_status() -> CdnStatus {
    // 等启动测速收敛（有 5s 超时兜底，正常秒回）；前端据此改写图片域名
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while PROBE_DONE.get().is_none() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    let state_snapshot = state().read().map(|s| s.clone()).unwrap_or_default();
    let entries = configured_lines()
        .into_iter()
        .map(|base| CdnLineEntry {
            host: host_of(&base).unwrap_or_else(|| base.clone()),
            latency_ms: state_snapshot
                .latency
                .iter()
                .find(|(b, _)| b == &base)
                .and_then(|(_, ms)| *ms),
            base,
        })
        .collect();
    CdnStatus {
        mode: state_snapshot.mode.unwrap_or_else(|| "auto".to_string()),
        active: active_base().unwrap_or_default(),
        active_host: active_host().unwrap_or_default(),
        primary_host: primary_host().unwrap_or_default(),
        entries,
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn cdn_set_mode(mode: String) -> Result<(), String> {
    set_mode(&mode)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_mode_maps_to_index() {
        let lines = vec![
            "https://a.example".to_string(),
            "https://b.example".to_string(),
            "https://c.example".to_string(),
        ];
        assert_eq!(resolve_legacy("primary", &lines).as_deref(), Some("https://a.example"));
        assert_eq!(resolve_legacy("mirror", &lines).as_deref(), Some("https://b.example"));
        assert_eq!(resolve_legacy("line3", &lines).as_deref(), Some("https://c.example"));
        assert_eq!(resolve_legacy("bogus", &lines), None);
    }

    #[test]
    fn rewrite_ignores_foreign_and_unconfigured() {
        // 环境未配置备用线路时（CI/干净克隆），rewrite 必须原样返回
        if configured_lines().len() <= 1 {
            let u = "https://example.com/file/sfm/a.zip";
            assert_eq!(rewrite_url(u), u);
        }
    }

    #[test]
    fn split_bases_trims_and_keeps_order() {
        assert_eq!(
            split_bases(" https://a/x/ , https://b/x ,, "),
            vec!["https://a/x".to_string(), "https://b/x".to_string()]
        );
    }
}
