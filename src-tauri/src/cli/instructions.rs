//! CLI「详细说明」输入与本地图片处理。
//!
//! GUI 的 MarkdownEditor 会把粘贴的图片暂存在前端内存（`imgbed://pending/...`），
//! 保存时再由 `resolveTranslationImages` 上传图床并替换 URL。CLI 没有前端进程，
//! 因此这里用「本地文件路径」作为等价输入：扫描 Markdown 图片语法，把指向本地
//! 文件的图片按 GUI 同款图种流程上传到 `sfm/<mod_id>/images/<lang>`，再替换成 CDN URL。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::Value;
use uuid::Uuid;

use crate::api;
use crate::db::image_polyglot::build_image_polyglot;

/// 服务端上传接口对单文件的硬上限是 20 MiB；图种会额外包一层封面，预留 8 KiB。
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024 - 8 * 1024;

/// `--instructions` 或 `--instructions-file` 读出的正文与相对路径基准目录。
pub struct LoadedInstructions {
    pub text: String,
    /// 正文里的相对图片路径相对于该目录；`--instructions` 时为当前工作目录。
    pub base_dir: PathBuf,
}

/// 上传并替换后的说明正文，以及本次新上传的图片 URL（供落库失败时清理）。
pub struct ResolvedInstructions {
    pub markdown: String,
    pub uploaded: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DestSpan {
    start: usize,
    end: usize,
}

#[derive(Debug, Clone)]
struct LocalTarget {
    path: PathBuf,
    /// URL 在 dest 文本内的字节区间（不含 `<...>` 与 title）。
    url_start: usize,
    url_end: usize,
}

/// 读取说明来源：`--instructions-file` 优先，二者互斥由 clap 保证。
pub fn load(
    inline: Option<&str>,
    file: Option<&str>,
) -> Result<Option<LoadedInstructions>, String> {
    if let Some(raw_path) = file {
        let path = PathBuf::from(raw_path);
        if !path.is_file() {
            return Err(format!(
                "--instructions-file 不存在或不是文件：{}",
                path.display()
            ));
        }
        let text = std::fs::read_to_string(&path)
            .map_err(|e| format!("读取 --instructions-file 失败（{}）: {e}", path.display()))?;
        // Windows 记事本可能带 UTF-8 BOM，留在正文里会变成正文首字符。
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
        let base_dir = match path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
            _ => std::env::current_dir().map_err(|e| format!("获取当前目录失败: {e}"))?,
        };
        return Ok(Some(LoadedInstructions { text, base_dir }));
    }
    match inline {
        Some(text) => {
            let base_dir = std::env::current_dir().map_err(|e| format!("获取当前目录失败: {e}"))?;
            Ok(Some(LoadedInstructions {
                text: text.to_string(),
                base_dir,
            }))
        }
        None => Ok(None),
    }
}

/// 校验说明里的本地图片引用：
/// - 有可上传的本地图片时返回 true（调用方需要走“建记录—上传—补写”流程）；
/// - 引用了本地图片但文件不存在时返回 Err，避免发布出破图、并误删旧说明里的图片。
pub fn validate_local_images(text: &str, base_dir: &Path) -> Result<bool, String> {
    let mut has = false;
    for span in find_image_dests(text) {
        let dest = &text[span.start..span.end];
        if let Some(target) = pick_local_target(dest, base_dir) {
            validate_image_file(&target.path)?;
            has = true;
            continue;
        }
        if let Some((reference, path)) = missing_local_image(dest, base_dir) {
            return Err(format!(
                "说明里的图片引用指向不存在的本地文件：{}（{}）",
                path.display(),
                reference
            ));
        }
    }
    Ok(has)
}

/// 上传说明中的本地图片并替换为 CDN URL。任一图片失败即中止，并清理本次已上传的图片。
pub async fn resolve_images(
    text: &str,
    base_dir: &Path,
    mod_id: u64,
    lang: &str,
) -> Result<ResolvedInstructions, String> {
    let spans = find_image_dests(text);
    if spans.is_empty() {
        return Ok(ResolvedInstructions {
            markdown: text.to_string(),
            uploaded: Vec::new(),
        });
    }

    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    let mut cache: HashMap<PathBuf, String> = HashMap::new();
    let mut uploaded: Vec<String> = Vec::new();

    for span in spans {
        let dest = &text[span.start..span.end];
        let Some(target) = pick_local_target(dest, base_dir) else {
            continue;
        };
        let url = if let Some(url) = cache.get(&target.path) {
            url.clone()
        } else {
            let url = match upload_image(&target.path, mod_id, lang).await {
                Ok(url) => url,
                Err(e) => {
                    // 本次已传的图片都还没落库，就地清掉，避免成为孤儿。
                    delete_uploaded_images(&uploaded).await;
                    return Err(e);
                }
            };
            cache.insert(target.path.clone(), url.clone());
            uploaded.push(url.clone());
            url
        };
        replacements.push((
            span.start + target.url_start,
            span.start + target.url_end,
            url,
        ));
    }

    Ok(ResolvedInstructions {
        markdown: apply_replacements(text, replacements),
        uploaded,
    })
}

/// 尽力删除本次上传但未落库的图片（失败只忽略，不阻断主流程报错）。
pub async fn delete_uploaded_images(urls: &[String]) {
    if urls.is_empty() {
        return;
    }
    let tasks = urls
        .iter()
        .map(|url| crate::db::db_delete_imgbed_file(url.clone()));
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        futures_util::future::join_all(tasks),
    )
    .await;
}

/// 内容更新成功后，清理旧说明里已不再被引用的图床图片。
/// 服务端会先扫描全库引用，仍被其它语言/帖子使用的图片不会被删。
pub async fn cleanup_removed_images(old_text: &str, new_text: &str) {
    let removed = removed_image_urls(old_text, new_text);
    if removed.is_empty() {
        return;
    }
    // 清理是尽力而为，不让它拖住已成功的发布流程。
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        crate::db::db_cleanup_imgbed_images(removed),
    )
    .await;
}

fn removed_image_urls(old_text: &str, new_text: &str) -> Vec<String> {
    // 用原文包含判断而不是“从新内容里再提取一遍”：新内容可能用引用式 Markdown、
    // HTML 等本模块没覆盖的写法，只要 URL 还出现在新正文里就保留，宁可少删不误删。
    let mut seen = HashSet::new();
    extract_remote_image_urls(old_text)
        .into_iter()
        .filter(|url| !new_text.contains(url.as_str()) && seen.insert(url.clone()))
        .collect()
}

/// 提取 Markdown / HTML 里的远程图片 URL（只收 http/https，本地路径与占位符忽略）。
pub fn extract_remote_image_urls(text: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut push = |url: &str| {
        let url = url.trim();
        if url.starts_with("http://") || url.starts_with("https://") {
            urls.push(url.to_string());
        }
    };

    for span in find_image_dests(text) {
        if let Some(url) = dest_url(&text[span.start..span.end]) {
            push(url);
        }
    }

    // 富文本说明里可能是 <img src="...">；大小写不敏感扫描，偏移按原串计算。
    let lower = text.to_ascii_lowercase();
    let mut i = 0usize;
    while let Some(pos) = lower[i..].find("<img") {
        let start = i + pos;
        let end = text[start..]
            .find('>')
            .map(|offset| start + offset + 1)
            .unwrap_or(text.len());
        if let Some(src) = attr_value(&text[start..end], "src") {
            push(&src);
        }
        i = end;
    }
    urls
}

fn dest_url(dest: &str) -> Option<&str> {
    let trimmed = dest.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('<') {
        return rest.find('>').map(|close| rest[..close].trim());
    }
    let end = trimmed.find(char::is_whitespace).unwrap_or(trimmed.len());
    Some(trimmed[..end].trim())
}

fn attr_value(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut search = 0usize;
    while let Some(pos) = lower[search..].find(name) {
        let idx = search + pos;
        let prev_ok = idx == 0
            || lower.as_bytes()[idx - 1].is_ascii_whitespace()
            || matches!(lower.as_bytes()[idx - 1], b'<' | b'/');
        if !prev_ok {
            search = idx + name.len();
            continue;
        }
        let after = lower[idx + name.len()..].trim_start();
        if !after.starts_with('=') {
            search = idx + name.len();
            continue;
        }
        let rest = after[1..].trim_start();
        let quote = rest.chars().next()?;
        if quote == '"' || quote == '\'' {
            let end = rest[1..].find(quote)?;
            return Some(rest[1..1 + end].to_string());
        }
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '>')
            .unwrap_or(rest.len());
        return Some(rest[..end].to_string());
    }
    None
}

fn validate_image_file(path: &Path) -> Result<(), String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("读取图片信息失败（{}）: {e}", path.display()))?;
    if meta.len() == 0 {
        return Err(format!("图片为空：{}", path.display()));
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err(format!("图片超过 20 MiB 上限：{}", path.display()));
    }
    Ok(())
}

async fn upload_image(path: &Path, mod_id: u64, lang: &str) -> Result<String, String> {
    validate_image_file(path)?;

    let out = std::env::temp_dir().join(format!("sfmmm-cli-image-{}.jpg", Uuid::new_v4()));
    let src = path.to_path_buf();
    let dst = out.clone();
    let build_result = tokio::task::spawn_blocking(move || build_image_polyglot(&src, &dst))
        .await
        .map_err(|e| format!("生成图片图种任务失败: {e}"))?;
    if let Err(e) = build_result {
        let _ = std::fs::remove_file(&out);
        return Err(e);
    }

    let unique = Uuid::new_v4().simple().to_string();
    let stem = sanitize_stem(path.file_stem().and_then(|s| s.to_str()).unwrap_or("image"));
    let upload_name = format!("{}_{}.jpg", &unique[..8], stem);
    let folder = format!("sfm/{mod_id}/images/{lang}");

    // 与 GUI 的 uploadImageToImgbed 保持一致：telegram 通道、原文件名、图片图种。
    let result = api::upload_file(
        out.to_string_lossy().to_string(),
        upload_name,
        folder,
        Some("telegram".to_string()),
        Some("origin".to_string()),
        None,
        None,
    )
    .await;
    let _ = std::fs::remove_file(&out);

    let res = result?;
    if !res.success {
        return Err(res.message);
    }
    let url = res
        .data
        .as_ref()
        .and_then(|d| {
            d.get("url")
                .or_else(|| d.get("public_url"))
                .or_else(|| d.get("src"))
        })
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if url.is_empty() {
        return Err("图片上传响应缺少 URL".to_string());
    }
    Ok(url)
}

fn sanitize_stem(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_control()
            || matches!(
                ch,
                '/' | '\\' | '"' | '\'' | '?' | '*' | '<' | '>' | '|' | ':'
            )
        {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "image".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

/// 扫描 Markdown 图片语法，返回 dest 区间（括号配平，跳过转义字符）。
fn find_image_dests(text: &str) -> Vec<DestSpan> {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] != b'!' || bytes[i + 1] != b'[' || is_escaped(bytes, i) {
            i += 1;
            continue;
        }

        // alt 段：方括号配平
        let mut j = i + 2;
        let mut depth = 1usize;
        while j < bytes.len() {
            match bytes[j] {
                b'\\' => {
                    j += 2;
                    continue;
                }
                b'[' => depth += 1,
                b']' => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                _ => {}
            }
            j += 1;
        }
        if depth != 0 || j + 1 >= bytes.len() || bytes[j + 1] != b'(' {
            i += 1;
            continue;
        }

        // dest 段：圆括号配平
        let mut k = j + 2;
        let mut pdepth = 1usize;
        while k < bytes.len() {
            match bytes[k] {
                b'\\' => {
                    k += 2;
                    continue;
                }
                b'(' => pdepth += 1,
                b')' => {
                    pdepth -= 1;
                    if pdepth == 0 {
                        break;
                    }
                }
                _ => {}
            }
            k += 1;
        }
        if pdepth == 0 {
            spans.push(DestSpan {
                start: j + 2,
                end: k,
            });
            i = k + 1;
        } else {
            i += 1;
        }
    }
    spans
}

fn is_escaped(bytes: &[u8], pos: usize) -> bool {
    let mut count = 0usize;
    let mut p = pos;
    while p > 0 && bytes[p - 1] == b'\\' {
        count += 1;
        p -= 1;
    }
    count % 2 == 1
}

/// 从 dest 文本里挑出本地图片路径：
/// 1. 优先 CommonMark 的 URL 段（`<...>` 或首个空白之前）；
/// 2. 兼容用户直接写含空格的本地路径（此时整段 dest 就是路径）。
fn pick_local_target(dest: &str, base_dir: &Path) -> Option<LocalTarget> {
    let trimmed = dest.trim();
    if trimmed.is_empty() {
        return None;
    }
    let trimmed_start = dest.len() - dest.trim_start().len();

    if let Some(rest) = trimmed.strip_prefix('<') {
        if let Some(close) = rest.find('>') {
            let inner_raw = &rest[..close];
            let inner = inner_raw.trim();
            if let Some(path) = resolve_local_path(inner, base_dir) {
                let inner_start = inner_raw.len() - inner_raw.trim_start().len();
                let url_start = trimmed_start + 1 + inner_start;
                return Some(LocalTarget {
                    path,
                    url_start,
                    url_end: url_start + inner.len(),
                });
            }
        }
        return None;
    }

    let ws = trimmed.find(char::is_whitespace);
    let url_end = ws.unwrap_or(trimmed.len());
    if let Some(path) = resolve_local_path(&trimmed[..url_end], base_dir) {
        return Some(LocalTarget {
            path,
            url_start: trimmed_start,
            url_end: trimmed_start + url_end,
        });
    }

    // 没有尖括号、路径里又带空格：整段看起来不是 URL/title 时按路径再试一次
    if ws.is_some() {
        if let Some(path) = resolve_local_path(trimmed, base_dir) {
            return Some(LocalTarget {
                path,
                url_start: trimmed_start,
                url_end: trimmed_start + trimmed.len(),
            });
        }
    }
    None
}

fn resolve_local_path(raw: &str, base_dir: &Path) -> Option<PathBuf> {
    let path = candidate_path(raw, base_dir)?;
    if path.is_file() && is_supported_image(&path) {
        Some(path)
    } else {
        None
    }
}

/// 把 Markdown dest 里的候选串解析成绝对/相对路径；不检查文件是否存在。
fn candidate_path(raw: &str, base_dir: &Path) -> Option<PathBuf> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let raw = match strip_file_scheme(raw) {
        Some(path) => path,
        None => {
            if is_remote_like(raw) {
                return None;
            }
            raw
        }
    };
    let path = PathBuf::from(raw);
    Some(if path.is_absolute() {
        path
    } else {
        base_dir.join(path)
    })
}

/// dest 里若引用了一个“看起来是本地图片”但文件不存在的路径，返回引用原文与解析后的路径。
fn missing_local_image(dest: &str, base_dir: &Path) -> Option<(String, PathBuf)> {
    let trimmed = dest.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut candidates: Vec<&str> = Vec::new();
    if let Some(url) = dest_url(dest) {
        candidates.push(url);
    }
    // 兼容没加尖括号、路径里带空格的写法：整段 dest 再试一次。
    if !trimmed.starts_with('<') && candidates.first().copied() != Some(trimmed) {
        candidates.push(trimmed);
    }
    for candidate in candidates {
        if looks_like_local_image(candidate) {
            let path = candidate_path(candidate, base_dir)
                .unwrap_or_else(|| PathBuf::from(candidate.trim()));
            return Some((candidate.to_string(), path));
        }
    }
    None
}

fn looks_like_local_image(raw: &str) -> bool {
    let raw = raw.trim();
    if raw.is_empty() {
        return false;
    }
    let raw = match strip_file_scheme(raw) {
        Some(path) => path,
        None => {
            if is_remote_like(raw) {
                return false;
            }
            raw
        }
    };
    is_supported_image(Path::new(raw))
}

fn is_remote_like(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("//")
        || lower.contains("://")
}

fn strip_file_scheme(raw: &str) -> Option<&str> {
    let lower = raw.to_ascii_lowercase();
    if !lower.starts_with("file://") {
        return None;
    }
    let rest = &raw["file://".len()..];
    #[cfg(windows)]
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    Some(rest)
}

fn is_supported_image(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "jfif" | "gif" | "webp" | "bmp" | "avif"
    )
}

fn apply_replacements(text: &str, mut replacements: Vec<(usize, usize, String)>) -> String {
    replacements.sort_by_key(|(start, _, _)| *start);
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    for (start, end, value) in replacements {
        if start < last || end < start || end > text.len() {
            continue;
        }
        out.push_str(&text[last..start]);
        out.push_str(&value);
        last = end;
    }
    out.push_str(&text[last..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("sfmmm-cli-instructions-{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn finds_markdown_image_dests() {
        let text = "a ![x](pics/a.png) b ![y](<pics/a b.png> \"t\")";
        let spans = find_image_dests(text);
        assert_eq!(spans.len(), 2);
        assert_eq!(&text[spans[0].start..spans[0].end], "pics/a.png");
        assert_eq!(&text[spans[1].start..spans[1].end], "<pics/a b.png> \"t\"");
    }

    #[test]
    fn handles_brackets_escapes_and_nested_parens() {
        let text = r"\![no](a.png) ![alt [x]](b.png) ![](c(d).png)";
        let spans = find_image_dests(text);
        assert_eq!(spans.len(), 2);
        assert_eq!(&text[spans[0].start..spans[0].end], "b.png");
        assert_eq!(&text[spans[1].start..spans[1].end], "c(d).png");
    }

    #[test]
    fn picks_url_part_and_angle_wrapped_paths() {
        let dir = temp_dir("pick");
        std::fs::write(dir.join("a.png"), b"x").unwrap();
        std::fs::write(dir.join("a b.png"), b"x").unwrap();

        let dest = "a.png \"title\"";
        let target = pick_local_target(dest, &dir).unwrap();
        assert_eq!(&dest[target.url_start..target.url_end], "a.png");

        let dest = "<a b.png> \"title\"";
        let target = pick_local_target(dest, &dir).unwrap();
        assert_eq!(&dest[target.url_start..target.url_end], "a b.png");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn skips_remote_and_missing_paths() {
        let dir = temp_dir("skip");
        assert!(pick_local_target("https://example.com/a.png", &dir).is_none());
        assert!(pick_local_target("missing.png", &dir).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn extracts_remote_urls_from_markdown_and_html() {
        let text = "![a](https://cdn.example/x.jpg \"t\") \
                    <img src='https://cdn.example/y.png'> ![local](a.png)";
        let urls = extract_remote_image_urls(text);
        assert_eq!(
            urls,
            vec![
                "https://cdn.example/x.jpg".to_string(),
                "https://cdn.example/y.png".to_string(),
            ]
        );
    }

    #[test]
    fn validates_missing_local_images_instead_of_silently_shipping_them() {
        let dir = temp_dir("validate");
        std::fs::write(dir.join("ok.png"), b"x").unwrap();

        assert!(validate_local_images("![a](ok.png)", &dir).unwrap());
        assert!(!validate_local_images("![a](https://cdn.example/a.png)", &dir).unwrap());
        assert!(!validate_local_images("![a](https://cdn.example/a.png \"title\")", &dir).unwrap());
        assert!(validate_local_images("![a](missing.png)", &dir).is_err());
        assert!(validate_local_images("![a](<missing file.png>)", &dir).is_err());
        assert!(validate_local_images("![a](missing file.png)", &dir).is_err());
        std::fs::write(dir.join("empty.png"), b"").unwrap();
        assert!(validate_local_images("![a](empty.png)", &dir).is_err());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn keeps_urls_still_present_in_new_text() {
        let old = "![a](https://cdn.example/a.png) ![b](https://cdn.example/b.png)";
        // b 仍以引用式 Markdown 使用，只是本模块不解析；按原文包含判断必须保留。
        let new = "![a][id]\n\n[id]: https://cdn.example/a.png";
        let removed = removed_image_urls(old, new);
        assert_eq!(removed, vec!["https://cdn.example/b.png".to_string()]);
        assert!(removed_image_urls(old, old).is_empty());
    }

    #[test]
    fn applies_replacements_in_order() {
        let text = "![a](x.png) ![b](y.png)";
        let spans = find_image_dests(text);
        let out = apply_replacements(
            text,
            vec![
                (spans[0].start, spans[0].end, "U1".to_string()),
                (spans[1].start, spans[1].end, "U2".to_string()),
            ],
        );
        assert_eq!(out, "![a](U1) ![b](U2)");
    }

    #[test]
    fn loads_file_with_parent_as_base_dir() {
        let dir = temp_dir("load");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, "![a](pic.png)").unwrap();
        let loaded = load(None, Some(doc.to_str().unwrap())).unwrap().unwrap();
        assert_eq!(loaded.text, "![a](pic.png)");
        assert_eq!(loaded.base_dir, dir);
        let _ = std::fs::remove_dir_all(dir);
    }
}
