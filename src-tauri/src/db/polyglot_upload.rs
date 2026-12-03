//! 发布上传：把前端 JSZip 生成的普通 ZIP 转成图种后再上传。
//!
//! 前端仍用 JSZip 处理选择/清单；这里只负责最后一步：
//! 普通 ZIP → AES-256 7z（header encryption，文件名不可见）→ 封面拼接 → 走现有上传通道。
//! 返回 `file_hash`（内层 7z SHA-256）和 `file_size`（外层大小），
//! `file_name` 仍保留原 `.zip` 名称给数据库（客户端还原后仍是普通 ZIP）。

use std::fs;
use std::path::PathBuf;

use serde_json::json;

use crate::db::polyglot;
use crate::db::ApiResponse;

/// 服务端上传上限；这里按图种外层大小检查，避免普通 ZIP 刚好 20MB 时
/// 加上封面后被服务端拒绝。
const MAX_POLYGLOT_SIZE: u64 = 20 * 1024 * 1024;

fn upload_name_for(file_name: &str) -> String {
    match file_name.strip_suffix(".zip") {
        Some(stem) if !stem.is_empty() => format!("{stem}.jpg"),
        _ if file_name.ends_with(".jpg") => file_name.to_string(),
        _ => format!("{file_name}.jpg"),
    }
}

fn temp_polyglot_path() -> PathBuf {
    std::env::temp_dir().join(format!(
        "sfmmm-polyglot-upload-{}.jpg",
        uuid::Uuid::new_v4()
    ))
}

fn outer_too_large(outer_size: u64) -> bool {
    outer_size > MAX_POLYGLOT_SIZE
}

#[tauri::command(rename_all = "snake_case")]
pub async fn db_polyglot_upload_zip(
    app: tauri::AppHandle,
    zip_path: String,
    file_name: String,
    folder: String,
    upload_id: Option<String>,
) -> Result<ApiResponse, String> {
    let src = PathBuf::from(&zip_path);
    if !src.is_file() {
        return Err(format!("待上传 ZIP 不存在: {zip_path}"));
    }
    let out = temp_polyglot_path();
    let poly_src = src.clone();
    let poly_out = out.clone();
    let meta = tokio::task::spawn_blocking(move || {
        polyglot::encrypt_plain_zip_to_polyglot_7z(&poly_src, &poly_out)
    })
    .await
    .map_err(|e| format!("生成图种任务失败: {e}"))?;
    let meta = match meta {
        Ok(meta) => meta,
        Err(e) => {
            let _ = fs::remove_file(&out);
            return Err(e);
        }
    };
    if outer_too_large(meta.outer_size) {
        let _ = fs::remove_file(&out);
        return Err(format!(
            "图种外层大小 {:.1}MB 超过 20MB 上限（含封面；请缩小普通 ZIP）",
            meta.outer_size as f64 / 1024.0 / 1024.0
        ));
    }

    let upload_name = upload_name_for(&file_name);
    let result = crate::db::image::db_imgbed_upload_file(
        app,
        out.to_string_lossy().to_string(),
        upload_name,
        folder,
        Some("telegram".to_string()),
        None,
        upload_id,
        None,
    )
    .await;
    let _ = fs::remove_file(&out);
    let mut resp = result?;
    if !resp.success {
        return Ok(resp);
    }
    let Some(data) = resp.data.as_mut() else {
        return Err("上传返回缺少数据".into());
    };
    if let Some(obj) = data.as_object_mut() {
        obj.insert("file_name".into(), json!(file_name));
        obj.insert("file_size".into(), json!(meta.outer_size));
        obj.insert("file_hash".into(), json!(meta.inner_hash));
        obj.insert("polyglot".into(), json!(true));
    }
    resp.message = "图种上传成功".into();
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_name_keeps_zip_db_name() {
        assert_eq!(upload_name_for("demo_zh.zip"), "demo_zh.jpg");
        assert_eq!(upload_name_for("demo.zip"), "demo.jpg");
        assert_eq!(upload_name_for("demo"), "demo.jpg");
        assert_eq!(upload_name_for("demo.jpg"), "demo.jpg");
    }

    #[test]
    fn outer_polyglot_limit_is_inclusive() {
        assert!(!outer_too_large(MAX_POLYGLOT_SIZE));
        assert!(outer_too_large(MAX_POLYGLOT_SIZE + 1));
    }
}
