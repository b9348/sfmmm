//! CLI 专用门面：把 `db` 内部的 `pub(crate)` 逻辑以稳定的 `pub` API 暴露给
//! `src/bin/sfmmm.rs`（独立 crate 只能访问 `pub` 项）。不提升原函数可见性，
//! 保持既有封装边界。
//!
//! 提供的能力：
//! - `config_dir` / `token_uid` / `resolve_game_path`：登录态与本地配置读取。
//! - `zip_fingerprints`：对已打包 zip 算 manifest / file_hashes / file_hash / size。
//! - `pack_local_sources`：把游戏目录内的本地文件/目录打包成 zip（口径与 GUI 一致）。

use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::db::hash::merge_file_hashes;
use crate::db::{
    added_entry_target, collect_manifest_paths, hash_archive,
    resolve_manifest, safe_zip_path, sha256_file, WorkspaceMeta,
};

/// bundle identifier，与 tauri.conf.json 的 `identifier` 一致，用于定位 GUI 的配置目录。
const IDENTIFIER: &str = "com.sfmmm.app";

/// 打包后的一组指纹，直接对应 `db_save_mod_file` 的入参。
#[derive(Debug, Clone, Serialize)]
pub struct Fingerprints {
    pub manifest: String,
    pub file_hashes: String,
    pub file_hash: String,
    pub file_size: i64,
}

/// 按 identifier 推导 GUI 配置目录（与 Tauri `app.path().app_config_dir()` 同址）。
pub fn config_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            if !appdata.trim().is_empty() {
                return PathBuf::from(appdata).join(IDENTIFIER);
            }
        }
        PathBuf::from(IDENTIFIER)
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.trim().is_empty() {
                return PathBuf::from(xdg).join(IDENTIFIER);
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(".config").join(IDENTIFIER);
        }
        PathBuf::from(IDENTIFIER)
    }
}

/// 本地解出令牌里的 uid（不验签，鉴权始终由服务端完成）。
/// 令牌格式见 AxumVue `auth.rs`：`v1.<base64url(payload)>.<sig>`。
pub fn token_uid(token: &str) -> Option<u64> {
    let rest = token.trim().strip_prefix("v1.")?;
    let (payload_b64, _) = rest.rsplit_once('.')?;
    let bytes = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    claims.get("uid")?.as_u64()
}

/// 只读打开 GUI 的 `config.db`，读 `config` 表中 `key='game_path'` 的值。
/// 显式 `--game-path` 优先；GUI 正在写入导致短暂 locked 时由调用方回退到显式参数。
pub fn resolve_game_path(explicit: Option<&str>) -> Result<String, String> {
    if let Some(p) = explicit {
        let p = p.trim();
        if p.is_empty() {
            return Err("--game-path 不能为空".into());
        }
        return Ok(p.to_string());
    }
    let db_path = config_dir().join("config.db");
    if !db_path.is_file() {
        return Err("未找到 GUI 配置库，请用 --game-path 指定游戏目录".into());
    }
    let conn = rusqlite::Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| format!("只读打开 config.db 失败（请用 --game-path）: {e}"))?;
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM config WHERE `key` = 'game_path'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("读取 game_path 失败: {e}"))?;
    value
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "GUI 未配置游戏路径，请用 --game-path 指定".into())
}

// rusqlite OptionalExtension 用于 query_row 的 Option 转换
use rusqlite::OptionalExtension;

/// 对已打包好的 zip 计算四项指纹。
pub fn zip_fingerprints(zip_path: &Path, category: &str, mod_key: &str) -> Result<Fingerprints, String> {
    let mut archive = ZipArchive::new(
        File::open(zip_path).map_err(|e| format!("打开 zip 失败: {e}"))?,
    )
    .map_err(|e| format!("zip 格式无效: {e}"))?;

    // 清单：收集所有条目（含目录条目末尾 /），从空原清单生成。
    let paths = collect_manifest_paths(&mut archive)?;
    let manifest = resolve_manifest("", &paths, true);
    if manifest.chars().count() > crate::db::mod_edit::MANIFEST_MAX_CHARS {
        return Err(format!(
            "文件清单超过 {} 字符限制，无法保存",
            crate::db::mod_edit::MANIFEST_MAX_CHARS
        ));
    }

    // 逐文件指纹：basename 键 + 安装根相对路径键双写（与前端 computeZipFileHashes 一致）。
    let mut by_name: HashMap<String, String> = HashMap::new();
    let mut by_path: HashMap<String, String> = HashMap::new();
    hash_archive(&mut archive, category, mod_key, &mut by_name, &mut by_path, 0)?;
    let merged = merge_file_hashes(&by_name, &by_path);
    let file_hashes = serde_json::to_string(&merged)
        .map_err(|e| format!("序列化 file_hashes 失败: {e}"))?;

    let file_hash = sha256_file(zip_path)?;
    let file_size = fs::metadata(zip_path)
        .map_err(|e| format!("读取 zip 大小失败: {e}"))?
        .len() as i64;

    Ok(Fingerprints {
        manifest,
        file_hashes,
        file_hash,
        file_size,
    })
}

/// 递归收集目录内的文件（跳过符号链接，避免把游戏目录外的文件读进来）。
fn collect_files(path: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("读取路径失败（{}）: {e}", path.display()))?;
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    if meta.is_file() {
        out.push(path.to_path_buf());
        return Ok(());
    }
    if !meta.is_dir() {
        return Ok(());
    }
    let mut entries: Vec<PathBuf> = fs::read_dir(path)
        .map_err(|e| format!("读取目录失败（{}）: {e}", path.display()))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .collect();
    entries.sort();
    for entry in entries {
        collect_files(&entry, out)?;
    }
    Ok(())
}

/// 把游戏目录内的本地文件/目录打包成 zip，并返回指纹。
///
/// `sources` 中每项可以是文件或目录；目录会被递归展开。包内路径完全复用
/// `added_entry_target`（dll 平铺 basename / v1 相对 CustomMissions /
/// composite 相对游戏根 / v2 相对 CustomMissions2/<mod_key>），并经过
/// `validate_added_path` → `safe_zip_path` 校验，与 GUI 编辑页口径一致。
pub fn pack_local_sources(
    sources: &[String],
    category: &str,
    mod_key: &str,
    game_path: Option<&str>,
    out_path: &Path,
) -> Result<Fingerprints, String> {
    let category = crate::db::mod_edit::sanitize_category(Some(category))
        .ok_or_else(|| format!("未知分类：{category}（有效值：v1/v2/dll/composite）"))?;

    let game = match category.as_str() {
        "dll" => None, // dll 按 basename 平铺，不需要游戏路径
        _ => Some(PathBuf::from(resolve_game_path(game_path)?)),
    };

    let mut meta = WorkspaceMeta::default();
    meta.category = category.clone();
    meta.mod_key = mod_key.to_string();
    // local_source 留空：v2 走 game/CustomMissions2/<mod_key> 分支，
    // 与「只打包游戏目录内文件」的口径一致。

    let mut files: Vec<PathBuf> = Vec::new();
    for raw in sources {
        if raw.trim().is_empty() {
            continue;
        }
        collect_files(Path::new(raw), &mut files)?;
    }
    if files.is_empty() {
        return Err("没有可打包的文件".into());
    }

    // 目标路径 → 源文件；重复目标以最后一次为准（与 GUI add_files 一致）。
    let mut jobs: HashMap<String, PathBuf> = HashMap::new();
    let mut duplicates: Vec<String> = Vec::new();
    for src in files {
        let target = added_entry_target(&meta, &src, game.as_deref())?;
        if jobs.contains_key(&target) {
            duplicates.push(target.clone());
        }
        jobs.insert(target, src);
    }
    if !duplicates.is_empty() {
        duplicates.sort();
        return Err(format!("包内路径重复：{}", duplicates.join("、")));
    }

    // 收集祖先目录条目（末尾 /），与 GUI 清单口径一致。
    let mut dirs: BTreeSet<String> = BTreeSet::new();
    for target in jobs.keys() {
        let parts: Vec<&str> = target.split('/').collect();
        for i in 1..parts.len() {
            let dir = parts[..i].join("/");
            if !dir.is_empty() {
                dirs.insert(format!("{dir}/"));
            }
        }
    }

    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建输出目录失败: {e}"))?;
        }
    }
    let tmp = out_path.with_extension("zip.tmp");
    let _ = fs::remove_file(&tmp);
    let file = File::create(&tmp).map_err(|e| format!("创建 zip 失败: {e}"))?;
    let mut writer = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    for dir in &dirs {
        writer
            .add_directory(dir.trim_end_matches('/'), options)
            .map_err(|e| format!("写入目录条目失败: {e}"))?;
    }
    let mut targets: Vec<String> = jobs.keys().cloned().collect();
    targets.sort();
    for target in &targets {
        // 防御：即便 added_entry_target 已校验，写包前再过一次 safe_zip_path。
        let safe = safe_zip_path(target)?;
        let src = jobs
            .get(target)
            .ok_or_else(|| format!("内部错误：缺少源文件 {target}"))?;
        let mut reader = File::open(src)
            .map_err(|e| format!("读取源文件失败（{}）: {e}", src.display()))?;
        writer
            .start_file(&safe, options)
            .map_err(|e| format!("写入 zip 条目失败: {e}"))?;
        std::io::copy(&mut reader, &mut writer)
            .map_err(|e| format!("写入 zip 内容失败: {e}"))?;
    }
    writer.finish().map_err(|e| format!("完成 zip 失败: {e}"))?;
    fs::rename(&tmp, out_path).map_err(|e| format!("重命名 zip 失败: {e}"))?;

    zip_fingerprints(out_path, &category, mod_key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_uid_decodes_payload_without_verify() {
        let payload = URL_SAFE_NO_PAD.encode(br#"{"uid":42,"iat":1,"exp":2}"#);
        let token = format!("v1.{payload}.fakesig");
        assert_eq!(token_uid(&token), Some(42));
        assert_eq!(token_uid("not-a-token"), None);
        assert_eq!(token_uid("v1.!!!.sig"), None);
    }

    #[test]
    fn config_dir_uses_identifier() {
        let dir = config_dir();
        assert!(dir.to_string_lossy().contains(IDENTIFIER));
    }
}
