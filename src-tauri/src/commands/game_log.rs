//! 发评论（直接回复楼主）附带的 BepInEx 日志：固定路径探测 + 复用 `api::upload_file` 上传。
//!
//! 路径由 Rust 侧从本地 `config.game_path` 拼出，前端不传任意路径：
//! `<game_path>/BepInEx/LogOutput.log`。上传后落到 `sfm/logs/`，
//! 由服务端负责 7 天保留期与到期删除（未被评论引用的孤儿同样 7 天后回收）。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::Emitter;

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const LOG_RELATIVE_DIR: &str = "BepInEx";
const LOG_FILE_NAME: &str = "LogOutput.log";
const LOG_FOLDER: &str = "sfm/logs";
const PROGRESS_EVENT: &str = "imgbed-upload-progress";

#[derive(Serialize)]
pub struct GameLogInfo {
    game_path: String,
    path: String,
    exists: bool,
    size: u64,
    /// 日志最后一次写入时间（Unix 秒），供前端提示日志是否过旧。
    modified_at: Option<u64>,
}

#[derive(Serialize)]
pub struct UploadedGameLog {
    url: String,
    size: u64,
    file_name: String,
}

#[derive(Clone, Serialize)]
struct LogUploadProgress {
    upload_id: String,
    loaded: u64,
    total: u64,
    speed: u64,
}

struct SpeedMeter {
    last_bytes: u64,
    last_instant: Instant,
    speed: u64,
}

impl SpeedMeter {
    fn new() -> Self {
        Self {
            last_bytes: 0,
            last_instant: Instant::now(),
            speed: 0,
        }
    }

    fn update(&mut self, loaded: u64) -> u64 {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_instant).as_secs_f64();
        if elapsed >= 0.4 {
            self.speed = ((loaded.saturating_sub(self.last_bytes)) as f64 / elapsed) as u64;
            self.last_bytes = loaded;
            self.last_instant = now;
        }
        self.speed
    }
}

/// 从本地配置拼出固定日志路径，并校验实际路径仍在游戏根目录内。
fn game_log_path(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let game_path = crate::db::subscribe::read_game_path(app)?;
    let root = PathBuf::from(&game_path);
    let log_path = root.join(LOG_RELATIVE_DIR).join(LOG_FILE_NAME);
    if log_path.exists() {
        let root_canon = root
            .canonicalize()
            .map_err(|e| format!("游戏目录不可访问: {e}"))?;
        let log_canon = log_path
            .canonicalize()
            .map_err(|e| format!("日志文件不可访问: {e}"))?;
        if !log_canon.starts_with(&root_canon) {
            return Err("日志文件不在游戏根目录内".into());
        }
    }
    Ok((root, log_path))
}

#[tauri::command(rename_all = "snake_case")]
pub fn inspect_game_log(app: tauri::AppHandle) -> Result<GameLogInfo, String> {
    let (root, path) = game_log_path(&app)?;
    let meta = std::fs::metadata(&path).ok();
    let exists = meta.as_ref().is_some_and(|m| m.is_file());
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let modified_at = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t: SystemTime| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs());
    Ok(GameLogInfo {
        game_path: root.to_string_lossy().to_string(),
        path: path.to_string_lossy().to_string(),
        exists,
        size,
        modified_at,
    })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn upload_game_log(
    app: tauri::AppHandle,
    upload_id: String,
) -> Result<UploadedGameLog, String> {
    let (_, src) = game_log_path(&app)?;
    let meta = std::fs::metadata(&src)
        .map_err(|_| "未找到日志文件，请先启动一次游戏生成 BepInEx\\LogOutput.log".to_string())?;
    if !meta.is_file() {
        return Err("日志路径不是文件".into());
    }
    if meta.len() == 0 {
        return Err("日志文件为空，无法上传".into());
    }
    if meta.len() > MAX_LOG_BYTES {
        return Err(format!(
            "日志文件超过 2 MB（当前 {:.2} MB）",
            meta.len() as f64 / (1024.0 * 1024.0)
        ));
    }

    // 先做一份快照：游戏可能仍在写日志，直接上传会让 Content-Length 与实际字节数漂移。
    let temp = std::env::temp_dir().join(format!("sfmmm-game-log-{}.log", uuid::Uuid::new_v4()));
    if let Err(e) = tokio::fs::copy(&src, &temp).await {
        // copy 可能已经创建了半个临时文件，失败时一并清掉。
        let _ = tokio::fs::remove_file(&temp).await;
        return Err(format!("读取日志文件失败: {e}"));
    }
    let size = tokio::fs::metadata(&temp)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if size == 0 || size > MAX_LOG_BYTES {
        let _ = tokio::fs::remove_file(&temp).await;
        return Err("日志快照为空或超过 2 MB".into());
    }

    let app_for_progress = app.clone();
    let meter = Arc::new(Mutex::new(SpeedMeter::new()));
    let event_upload_id = upload_id.clone();
    let on_progress: crate::api::UploadProgressFn = Arc::new(move |loaded, total| {
        let speed = meter
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .update(loaded);
        let _ = app_for_progress.emit(
            PROGRESS_EVENT,
            LogUploadProgress {
                upload_id: event_upload_id.clone(),
                loaded,
                total,
                speed,
            },
        );
    });

    let result = crate::api::upload_file_with_limit(
        temp.to_string_lossy().to_string(),
        LOG_FILE_NAME.to_string(),
        LOG_FOLDER.to_string(),
        None,
        Some("origin".to_string()),
        Some(upload_id),
        Some(on_progress),
        MAX_LOG_BYTES,
    )
    .await;
    let _ = tokio::fs::remove_file(&temp).await;

    let response = result?;
    if !response.success {
        return Err(response.message);
    }
    let data = response
        .data
        .as_ref()
        .ok_or_else(|| "上传完成但未返回文件信息".to_string())?;
    let url = data
        .get("url")
        .or_else(|| data.get("public_url"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if url.is_empty() {
        return Err("上传完成但未返回文件地址".into());
    }
    Ok(UploadedGameLog {
        url: url.to_string(),
        size,
        file_name: LOG_FILE_NAME.to_string(),
    })
}
