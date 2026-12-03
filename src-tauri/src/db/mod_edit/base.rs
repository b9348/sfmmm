//! 底包获取与内容寻址缓存：云端文件行经 API 读取、下载校验、edit_base_cache。

use super::*;

use std::fs;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::db::download::{download_file, DEFAULT_DOWNLOAD_THREADS, DOWNLOAD_CONNECT_TIMEOUT};

/// 原包内容寻址缓存：`edit_base_cache/<sha256>.zip`。
/// 跨工作区 / 工作区被 TTL 清理后 / 同机其他有权限的作者都能复用，
/// 避免重复下载。缓存 TTL 比工作区更长，否则「工作区过期」就失去复用价值。
const BASE_CACHE_ROOT: &str = "edit_base_cache";
const BASE_CACHE_TTL_SECS: i64 = 30 * 24 * 3600;
const BASE_CACHE_QUOTA_BYTES: u64 = 1024 * 1024 * 1024;
const BASE_PLAIN_NAME: &str = "base.plain.zip";
const BASE_PLAIN_SOURCE_NAME: &str = "base.plain.source";


/// 读取该语言现有文件行（由服务端做权限校验）。
pub(crate) async fn fetch_base(
    mod_id: u64,
    user_id: u64,
    lang_code: String,
    force: bool,
) -> Result<BaseInfo, String> {
    crate::api::rpc_data(
        "db_get_edit_base",
        serde_json::json!({
            "mod_id": mod_id,
            "user_id": user_id,
            "lang_code": lang_code,
            "force": force,
        }),
    )
    .await
    .map_err(|e| format!("读取文件记录失败: {e}"))
}

async fn download_base_zip(file_url: &str, target: &Path) -> Result<(), String> {
    let part = target.with_extension("zip.part");
    let _ = fs::remove_file(&part);
    let client = reqwest::Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .user_agent(crate::db::user_agent())
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))?;
    let progress: crate::db::download::ProgressFn =
        Arc::new(|_p: crate::db::download::DownloadProgress| {});
    download_file(
        &client,
        file_url,
        &part,
        DEFAULT_DOWNLOAD_THREADS,
        progress,
        Arc::new(AtomicBool::new(false)),
    )
    .await
    .map_err(|e| format!("下载原压缩包失败: {e}"))?;
    if !part.is_file() {
        return Err("下载原压缩包失败：未得到有效文件".to_string());
    }
    // Windows 上 rename 会覆盖同名文件；失败则先删再试一次
    if let Err(e) = fs::rename(&part, target) {
        let _ = fs::remove_file(target);
        fs::rename(&part, target).map_err(|e2| format!("保存原压缩包失败: {e} / {e2}"))?;
    }
    Ok(())
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, String> {
    let mut f = fs::File::open(path).map_err(|e| format!("打开文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut f, &mut hasher).map_err(|e| format!("读取文件失败: {e}"))?;
    Ok(hex::encode(hasher.finalize()))
}

/// 底包的可读路径。7z 图种不能直接交给 `ZipArchive`（它只认 ZIP 前缀），
/// 下载/缓存后会在旁边生成一个无密码的 `base.plain.zip`；旧 ZIP 图种本身
/// 就带前缀，ZipArchive 能直接打开，不需要副本。
pub(crate) fn base_read_path(dir: &Path) -> PathBuf {
    let plain = dir.join(BASE_PLAIN_NAME);
    let source = dir.join(BASE_PLAIN_SOURCE_NAME);
    // 只有 plain 和它的来源指纹同时存在时才敢复用。来源文件在
    // ensure_base_plain 生成 plain 后写入；没有它说明是旧版本残留，
    // 或当前 base.zip 已经换过，不能拿旧 plain 当新底包。
    if plain.is_file() && source.is_file() {
        plain
    } else {
        dir.join("base.zip")
    }
}

/// 确保工作区里有一份可被 `ZipArchive` 读取的底包。
/// 只对 7z 内层生成 `base.plain.zip`；plain 必须与当前 base.zip 的内层
/// hash 绑定，不能仅凭“能打开”就复用上一代副本。
pub(crate) fn ensure_base_plain(dir: &Path) -> Result<(), String> {
    let container = dir.join("base.zip");
    if !container.is_file() {
        return Err("底包不存在，无法生成可读 ZIP".to_string());
    }
    let info = crate::db::polyglot::detect_container(&container)
        .map_err(|e| format!("识别底包格式失败: {e}"))?;
    let plain = dir.join(BASE_PLAIN_NAME);
    let source = dir.join(BASE_PLAIN_SOURCE_NAME);
    if info.format != crate::db::polyglot::InnerFormat::SevenZ {
        // 旧 ZIP 图种/普通 ZIP 可以由 ZipArchive 直接读；清掉可能残留的
        // 7z 展开副本和来源指纹，避免和当前底包不是同一代。
        let _ = fs::remove_file(&plain);
        let _ = fs::remove_file(&source);
        return Ok(());
    }

    let current_hash = crate::db::polyglot::package_hash(&container)
        .map_err(|e| format!("计算底包内层 hash 失败: {e}"))?;
    if plain.is_file() && source.is_file() {
        let source_matches = fs::read_to_string(&source)
            .ok()
            .map(|value| value.trim().eq_ignore_ascii_case(&current_hash))
            .unwrap_or(false);
        if source_matches {
            if let Ok(file) = fs::File::open(&plain) {
                if ZipArchive::new(file).is_ok() {
                    return Ok(());
                }
            }
        }
    }
    let _ = fs::remove_file(&plain);
    let _ = fs::remove_file(&source);
    crate::db::polyglot::restore_zip(&container, &plain)
        .map_err(|e| format!("底包 7z 还原成 ZIP 失败: {e}"))?;
    // 侧车文件是 plain 与当前 base.zip 的绑定凭证；写不进去就不要留下
    // 一个无法证明来源的 plain，宁可下次重新还原。
    let tmp_source = source.with_extension("source.tmp");
    let _ = fs::remove_file(&tmp_source);
    if let Err(e) = fs::write(&tmp_source, format!("{current_hash}\n")) {
        let _ = fs::remove_file(&tmp_source);
        let _ = fs::remove_file(&plain);
        return Err(format!("写入底包来源指纹失败: {e}"));
    }
    if let Err(e) = fs::rename(&tmp_source, &source) {
        let _ = fs::remove_file(&tmp_source);
        let _ = fs::remove_file(&plain);
        return Err(format!("保存底包来源指纹失败: {e}"));
    }
    Ok(())
}

pub(crate) fn remove_base_files(dir: &Path) {
    let _ = fs::remove_file(dir.join("base.zip"));
    let _ = fs::remove_file(dir.join(BASE_PLAIN_NAME));
    let _ = fs::remove_file(dir.join(BASE_PLAIN_SOURCE_NAME));
}

/// 底包文件校验：旧普通 ZIP 比整文件 SHA-256；新图种比内层容器的 SHA-256
/// （7z 或旧 ZIP）。先试整文件是为了保持旧 CDN 带尾随垃圾的包仍能通过，
/// 再回退到内层 hash。
pub(crate) fn package_hash_matches(path: &Path, expected: &str) -> bool {
    let expected = expected.trim();
    if expected.is_empty() {
        return false;
    }
    // 新图种直接比内层，避免为了旧格式兼容每次先读一遍 20MB 外层。
    if crate::db::polyglot::zip_offset(path)
        .map(|offset| offset > 0)
        .unwrap_or(false)
    {
        return crate::db::polyglot::package_hash(path)
            .map(|actual| actual.eq_ignore_ascii_case(expected))
            .unwrap_or(false);
    }
    if sha256_file(path)
        .map(|actual| actual.eq_ignore_ascii_case(expected))
        .unwrap_or(false)
    {
        return true;
    }
    crate::db::polyglot::package_hash(path)
        .map(|actual| actual.eq_ignore_ascii_case(expected))
        .unwrap_or(false)
}

/// 校验文件 sha256 是否与记录一致（忽略大小写差异）。
pub(crate) fn hash_matches(path: &Path, expected: &str) -> bool {
    sha256_file(path)
        .map(|actual| actual.eq_ignore_ascii_case(expected))
        .unwrap_or(false)
}

/// 下载原包并校验 sha256；不一致时删除本地副本，避免以错误基线继续打包。
async fn fetch_base_zip(
    file_url: &str,
    target: &Path,
    expected_hash: &str,
) -> Result<(), String> {
    download_base_zip(file_url, target).await?;
    if !package_hash_matches(target, expected_hash) {
        let _ = fs::remove_file(target);
        return Err(
            "下载的原压缩包与文件记录不一致（可能命中了 CDN 旧副本），请稍后重试".to_string(),
        );
    }
    if let Some(dir) = target.parent() {
        if let Err(e) = ensure_base_plain(dir) {
            remove_base_files(dir);
            return Err(e);
        }
    }
    Ok(())
}

// ── 原包内容寻址缓存（方案 B）─────────────────────────────────

fn is_valid_sha256_hex(hash: &str) -> bool {
    hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit())
}

fn base_cache_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_data_dir().ok().map(|d| d.join(BASE_CACHE_ROOT))
}

fn base_cache_file(app: &tauri::AppHandle, hash: &str) -> Option<PathBuf> {
    if !is_valid_sha256_hex(hash) {
        return None;
    }
    base_cache_dir(app).map(|d| d.join(format!("{}.zip", hash.to_ascii_lowercase())))
}

/// 命中缓存时把缓存复制到工作区 base.zip（复制而非直接引用，避免清理线程
/// 删除缓存文件时正在打包的 zip 句柄失效）。复制后仍按 hash 复核。
pub(crate) fn copy_from_base_cache(app: &tauri::AppHandle, target: &Path, hash: &str) -> bool {
    let Some(cache) = base_cache_file(app, hash) else {
        return false;
    };
    if !cache.is_file() || !package_hash_matches(&cache, hash) {
        return false;
    }
    let part = target.with_extension("zip.part");
    let _ = fs::remove_file(&part);
    if fs::copy(&cache, &part).is_err() {
        let _ = fs::remove_file(&part);
        return false;
    }
    if !package_hash_matches(&part, hash) {
        let _ = fs::remove_file(&part);
        return false;
    }
    if let Err(e) = fs::rename(&part, target) {
        let _ = fs::remove_file(target);
        if fs::rename(&part, target).is_err() {
            let _ = fs::remove_file(&part);
            return false;
        }
        log::warn!("缓存原包落盘失败，已删除旧文件重试: {e}");
    }
    if let Some(dir) = target.parent() {
        if ensure_base_plain(dir).is_err() {
            remove_base_files(dir);
            return false;
        }
    }
    true
}

/// 下载/校验成功后写入缓存（best-effort，失败只记日志）。
fn store_base_cache(app: &tauri::AppHandle, src: &Path, hash: &str) {
    let Some(cache) = base_cache_file(app, hash) else {
        return;
    };
    if cache.is_file() && package_hash_matches(&cache, hash) {
        return;
    }
    let Some(parent) = cache.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let tmp = cache.with_extension("zip.part");
    let _ = fs::remove_file(&tmp);
    if fs::copy(src, &tmp).is_err() || !package_hash_matches(&tmp, hash) {
        let _ = fs::remove_file(&tmp);
        return;
    }
    if fs::rename(&tmp, &cache).is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    log::info!("已缓存原压缩包: {}", cache.display());
}

/// 缓存清理：只处理 `<64位十六进制>.zip` 命名的文件，按 TTL + LRU 配额。
pub(crate) fn prune_base_cache(app: &tauri::AppHandle) {
    let Some(root) = base_cache_dir(app) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let now = now_secs();
    let mut files: Vec<(PathBuf, i64, u64)> = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        let Some(hash_part) = name.strip_suffix(".zip") else {
            continue;
        };
        if !is_valid_sha256_hex(hash_part) {
            continue;
        }
        let modified = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        if modified > 0 && now - modified > BASE_CACHE_TTL_SECS {
            let _ = fs::remove_file(&p);
            continue;
        }
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        files.push((p, modified, size));
    }
    let total: u64 = files.iter().map(|(_, _, s)| *s).sum();
    if total <= BASE_CACHE_QUOTA_BYTES {
        return;
    }
    files.sort_by_key(|(_, modified, _)| *modified);
    let mut remain = total;
    for (p, _, size) in files {
        if remain <= BASE_CACHE_QUOTA_BYTES {
            break;
        }
        if fs::remove_file(&p).is_ok() {
            remain = remain.saturating_sub(size);
        }
    }
}

/// 确保工作区 base.zip 可用：工作区已有 → 缓存命中 → 才真正下载。
/// 下载成功后写回缓存；下载校验失败保持原语义（删本地副本并报 CDN 旧副本）。
pub(crate) async fn ensure_base_zip(
    app: &tauri::AppHandle,
    dir: &Path,
    file_url: &str,
    expected_hash: &str,
) -> Result<(), String> {
    let target = dir.join("base.zip");
    if target.is_file() && package_hash_matches(&target, expected_hash) {
        ensure_base_plain(dir)?;
        let app_for_cache = app.clone();
        let src = target.clone();
        let hash = expected_hash.to_string();
        // 复制缓存不阻塞当前命令
        let _ = tokio::task::spawn_blocking(move || store_base_cache(&app_for_cache, &src, &hash));
        return Ok(());
    }
    remove_base_files(&dir);
    if copy_from_base_cache(app, &target, expected_hash) {
        log::info!("命中本地原包缓存: {expected_hash}");
        // 缓存里是原始 base.zip（可能是 7z 图种）；调用方随后会用
        // base_read_path 读它，必须在这里把 plain 副本准备好。
        ensure_base_plain(dir)?;
        return Ok(());
    }
    if file_url.trim().is_empty() {
        return Err("该语言文件记录缺少下载地址".to_string());
    }
    fetch_base_zip(file_url, &target, expected_hash).await?;
    ensure_base_plain(dir)?;
    let app_for_cache = app.clone();
    let src = target.clone();
    let hash = expected_hash.to_string();
    let _ = tokio::task::spawn_blocking(move || store_base_cache(&app_for_cache, &src, &hash));
    Ok(())
}

