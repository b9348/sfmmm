//! 图片图种：`[封面 JPEG（APP0 后插 APP15 标记）][真实图片字节]`。
//!
//! 外层是合法 JPEG，浏览器/系统看图只看到封面；客户端代理读取 APP15 里的
//! `real_offset/real_len`，按 Range 从真实图片起点读真图。
//! 旧普通图片没有 APP15 标记，代理原样透传。

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::fs_util::create_new_file;
use super::err;

/// 图片外层封面与 mod 包共用同一张图；偏移稳定、体积小。
pub const COVER: &[u8] = include_bytes!("../../assets/polyglot_cover.jpg");
pub const MAGIC: &[u8; 9] = b"SFMMMIMG1";
const APP15: u8 = 0xEF;
const APP0: u8 = 0xE0;
const SOS: u8 = 0xDA;
const MARKER_PAYLOAD_LEN: usize = 9 + 8 + 8 + 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageInfo {
    /// 真实图片在文件内的绝对偏移。
    pub real_offset: u64,
    /// 真实图片字节数。
    pub real_len: u64,
    /// 真实图片 SHA-256 前 16 字节。
    pub sha16: [u8; 16],
    /// 按真实图片文件头判断的 MIME。
    pub mime: &'static str,
}

impl ImageInfo {
    pub fn end(&self) -> u64 {
        self.real_offset.saturating_add(self.real_len)
    }
}

fn jpeg_segment_len(bytes: &[u8], pos: usize) -> Result<usize, String> {
    if pos + 4 > bytes.len() || bytes[pos] != 0xFF {
        return Err(format!("JPEG 段头无效，偏移 {pos}"));
    }
    let len = u16::from_be_bytes([bytes[pos + 2], bytes[pos + 3]]) as usize;
    if len < 2 {
        return Err(format!("JPEG 段长度无效，偏移 {pos}"));
    }
    Ok(len)
}

/// 找 APP0 之后的插入点；没有 APP0 就插在 SOI 之后。
fn insert_after_app0(cover: &[u8]) -> Result<usize, String> {
    if cover.len() < 4 || cover[0] != 0xFF || cover[1] != 0xD8 {
        return Err("封面不是 JPEG".into());
    }
    let mut pos = 2usize;
    while pos + 4 <= cover.len() {
        if cover[pos] != 0xFF {
            return Err("封面 JPEG 段结构损坏".into());
        }
        let marker = cover[pos + 1];
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        let seg_len = jpeg_segment_len(cover, pos)?;
        let end = pos + 2 + seg_len;
        if end > cover.len() {
            return Err("封面 JPEG 段越界".into());
        }
        if marker == APP0 {
            return Ok(end);
        }
        pos = end;
    }
    Ok(2)
}

fn marker_bytes(real_offset: u64, real_len: u64, sha16: &[u8; 16]) -> Vec<u8> {
    let seg_len = (MARKER_PAYLOAD_LEN + 2) as u16;
    let mut out = Vec::with_capacity(2 + seg_len as usize);
    out.extend_from_slice(&[0xFF, APP15]);
    out.extend_from_slice(&seg_len.to_be_bytes());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&real_offset.to_be_bytes());
    out.extend_from_slice(&real_len.to_be_bytes());
    out.extend_from_slice(sha16);
    out
}

/// 生成图片图种：封面插 APP15，尾部拼真实图片。
pub fn build_image_polyglot(true_image: &Path, out: &Path) -> Result<ImageInfo, String> {
    if out.exists() {
        return Err(format!("输出文件已存在，拒绝覆盖: {}", out.display()));
    }
    // 文件图种（封面 + 7z/zip）不是图片：若误走图片上传，套壳后代理只会
    // 解出内层压缩包，浏览器仍显示封面。直接拒绝，避免产出“永远显示封面”的图。
    if crate::db::polyglot::looks_like_polyglot(true_image) {
        return Err("这是文件图种（封面 + 压缩包），不能作为图片上传".into());
    }
    let mut payload = Vec::new();
    File::open(true_image)
        .map_err(|e| err("打开真实图片失败", e))?
        .read_to_end(&mut payload)
        .map_err(|e| err("读取真实图片失败", e))?;

    // 源文件已经是图片图种（例如用户把直链另存后重新上传）：先剥掉外层。
    // 不处理会二次套壳，代理只解一层，看到的仍然是封面。
    for _ in 0..4 {
        match parse_image_header(&payload) {
            Ok(Some(info)) if info.end() <= payload.len() as u64 => {
                let start = info.real_offset as usize;
                let end = info.end() as usize;
                payload = payload[start..end].to_vec();
            }
            _ => break,
        }
    }
    if payload.is_empty() {
        return Err("真实图片为空".into());
    }

    let insert_at = insert_after_app0(COVER)?;
    let marker_len = MARKER_PAYLOAD_LEN + 4; // FF+marker+len+payload
    let real_offset = COVER.len() as u64 + marker_len as u64;
    let mut hasher = Sha256::new();
    hasher.update(&payload);
    let digest = hasher.finalize();
    let mut sha16 = [0u8; 16];
    sha16.copy_from_slice(&digest[..16]);
    let marker = marker_bytes(real_offset, payload.len() as u64, &sha16);

    let mut out_bytes = Vec::with_capacity(COVER.len() + marker.len() + payload.len());
    out_bytes.extend_from_slice(&COVER[..insert_at]);
    out_bytes.extend_from_slice(&marker);
    out_bytes.extend_from_slice(&COVER[insert_at..]);
    out_bytes.extend_from_slice(&payload);

    let file = create_new_file(out)?;
    let mut file = file;
    file.write_all(&out_bytes)
        .map_err(|e| err("写入图片图种失败", e))?;
    file.flush().map_err(|e| err("刷新图片图种失败", e))?;

    Ok(ImageInfo {
        real_offset,
        real_len: payload.len() as u64,
        sha16,
        mime: detect_mime(&payload),
    })
}

fn parse_marker(data: &[u8], pos: usize) -> Result<Option<ImageInfo>, String> {
    if pos + 4 + MARKER_PAYLOAD_LEN > data.len() {
        return Ok(None);
    }
    if data[pos] != 0xFF || data[pos + 1] != APP15 {
        return Ok(None);
    }
    let seg_len = u16::from_be_bytes([data[pos + 2], data[pos + 3]]) as usize;
    if seg_len < MARKER_PAYLOAD_LEN + 2 {
        return Ok(None);
    }
    let payload = pos + 4;
    if &data[payload..payload + 9] != MAGIC {
        return Ok(None);
    }
    let real_offset = u64::from_be_bytes(
        data[payload + 9..payload + 17]
            .try_into()
            .map_err(|_| "读取 real_offset 失败".to_string())?,
    );
    let real_len = u64::from_be_bytes(
        data[payload + 17..payload + 25]
            .try_into()
            .map_err(|_| "读取 real_len 失败".to_string())?,
    );
    let mut sha16 = [0u8; 16];
    sha16.copy_from_slice(&data[payload + 25..payload + 41]);
    if real_len == 0 {
        return Ok(None);
    }
    // 真实图片必须从整个 APP15 段之后开始，不能指回封面头/标记自身，
    // 也不能落进更长的 APP15 段尾部。
    let segment_end = (pos + 2 + seg_len) as u64;
    if real_offset < segment_end {
        return Ok(None);
    }
    let mime = if real_offset < data.len() as u64 {
        let end = (real_offset + real_len).min(data.len() as u64) as usize;
        detect_mime(&data[real_offset as usize..end])
    } else {
        "application/octet-stream"
    };
    Ok(Some(ImageInfo {
        real_offset,
        real_len,
        sha16,
        mime,
    }))
}

/// 只解析头部标记，不要求整个真实图片都在 `data` 里。
/// 本地代理用它先取远端前 64KB，再按 Range 流式读取真实图片。
pub fn parse_image_header(data: &[u8]) -> Result<Option<ImageInfo>, String> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return Ok(None);
    }
    let mut pos = 2usize;
    while pos + 4 <= data.len() {
        if data[pos] != 0xFF {
            return Ok(None);
        }
        let marker = data[pos + 1];
        if marker == SOS || marker == 0xD9 {
            break;
        }
        let seg_len = jpeg_segment_len(data, pos)?;
        let next = pos + 2 + seg_len;
        if next > data.len() {
            return Ok(None);
        }
        if marker == APP15 {
            if let Some(info) = parse_marker(data, pos)? {
                return Ok(Some(info));
            }
        }
        pos = next;
    }
    Ok(None)
}

/// 解析图片图种；旧普通图片返回 `None`。
pub fn parse_image_polyglot(path: &Path) -> Result<Option<ImageInfo>, String> {
    let mut data = Vec::new();
    File::open(path)
        .map_err(|e| err("打开图片失败", e))?
        .read_to_end(&mut data)
        .map_err(|e| err("读取图片失败", e))?;
    let Some(info) = parse_image_header(&data)? else {
        return Ok(None);
    };
    if info.real_offset.saturating_add(info.real_len) > data.len() as u64 {
        return Ok(None);
    }
    Ok(Some(info))
}

/// 读取真实图片字节（小图/测试用；代理走 Range 时按偏移 seek）。
pub fn read_true_image(path: &Path, info: &ImageInfo) -> Result<Vec<u8>, String> {
    let mut file = File::open(path).map_err(|e| err("打开图片失败", e))?;
    file.seek(SeekFrom::Start(info.real_offset))
        .map_err(|e| err("定位真实图片失败", e))?;
    let mut data = Vec::with_capacity(info.real_len as usize);
    file.take(info.real_len)
        .read_to_end(&mut data)
        .map_err(|e| err("读取真实图片失败", e))?;
    if data.len() != info.real_len as usize {
        return Err("真实图片被截断".into());
    }
    Ok(data)
}

/// 真实图片文件头 → MIME。未知类型交给 octet-stream，浏览器仍会 sniff。
pub fn detect_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "application/octet-stream"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sfmmm-image-polyglot-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn png_payload() -> Vec<u8> {
        // 只需文件头 + 少量字节，够代理判断 MIME；不要求是完整 PNG。
        let mut v = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        v.extend_from_slice(b"true-image-payload");
        v
    }

    #[test]
    fn cover_is_jpeg_and_insert_after_app0() {
        assert_eq!(COVER.len(), 5_988);
        assert_eq!(&COVER[..3], &[0xFF, 0xD8, 0xFF]);
        let pos = insert_after_app0(COVER).unwrap();
        assert!(pos > 2);
        assert_eq!(COVER[2], 0xFF);
        assert_eq!(COVER[3], 0xE0);
        let seg_len = u16::from_be_bytes([COVER[4], COVER[5]]) as usize;
        assert_eq!(pos, 2 + 2 + seg_len);
    }

    #[test]
    fn image_polyglot_roundtrip_and_mime() {
        let dir = temp_dir("roundtrip");
        let true_file = dir.join("true.png");
        fs::write(&true_file, png_payload()).unwrap();
        let out = dir.join("cover.jpg");
        let info = build_image_polyglot(&true_file, &out).unwrap();
        assert_eq!(info.real_offset, (COVER.len() + 4 + MARKER_PAYLOAD_LEN) as u64);
        assert_eq!(info.real_len, png_payload().len() as u64);
        assert_eq!(info.mime, "image/png");
        let parsed = parse_image_polyglot(&out).unwrap().unwrap();
        assert_eq!(parsed, info);
        let bytes = read_true_image(&out, &parsed).unwrap();
        assert_eq!(bytes, png_payload());

        // 外层仍能被 JPEG 解析器接受（System.Drawing 在阶段 0 已验证同一个封面）。
        assert_eq!(&fs::read(&out).unwrap()[..3], &[0xFF, 0xD8, 0xFF]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reuploading_an_image_polyglot_is_normalized() {
        let dir = temp_dir("reupload");
        let true_file = dir.join("true.png");
        fs::write(&true_file, png_payload()).unwrap();
        let first = dir.join("first.jpg");
        build_image_polyglot(&true_file, &first).unwrap();

        // 把直链另存后再上传：源文件已带 APP15，必须剥掉旧封面再套新壳，
        // 否则代理只解一层，看到的仍是封面。
        let second = dir.join("second.jpg");
        let info = build_image_polyglot(&first, &second).unwrap();
        assert_eq!(info.real_len, png_payload().len() as u64);
        assert_eq!(info.mime, "image/png");
        assert_eq!(read_true_image(&second, &info).unwrap(), png_payload());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn file_polyglot_is_rejected_as_image() {
        let dir = temp_dir("file-polyglot");
        let src = dir.join("package.png");
        let mut bytes = COVER.to_vec();
        bytes.extend_from_slice(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]);
        fs::write(&src, &bytes).unwrap();
        let out = dir.join("cover.jpg");
        let err = build_image_polyglot(&src, &out).unwrap_err();
        assert!(err.contains("文件图种"), "unexpected error: {err}");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn old_plain_image_has_no_marker() {
        let dir = temp_dir("old");
        let out = dir.join("plain.jpg");
        fs::write(&out, COVER).unwrap();
        assert!(parse_image_polyglot(&out).unwrap().is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_or_truncated_marker_is_none() {
        let dir = temp_dir("bad");
        let out = dir.join("bad.jpg");
        let mut bytes = COVER.to_vec();
        bytes.extend_from_slice(&[0x00, 0x01, 0x02]);
        fs::write(&out, &bytes).unwrap();
        assert!(parse_image_polyglot(&out).unwrap().is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn detect_known_headers() {
        assert_eq!(detect_mime(&[0xFF, 0xD8, 0xFF, 0x00]), "image/jpeg");
        assert_eq!(
            detect_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(detect_mime(b"GIF89a...."), "image/gif");
        assert_eq!(detect_mime(b"RIFF\0\0\0\0WEBP"), "image/webp");
        assert_eq!(detect_mime(b"not-an-image"), "application/octet-stream");
    }

    #[test]
    fn truncated_true_range_is_none() {
        let dir = temp_dir("truncated");
        let true_file = dir.join("true.png");
        fs::write(&true_file, png_payload()).unwrap();
        let out = dir.join("cover.jpg");
        build_image_polyglot(&true_file, &out).unwrap();
        let mut bytes = fs::read(&out).unwrap();
        bytes.truncate(bytes.len() - 3);
        fs::write(&out, &bytes).unwrap();
        assert!(parse_image_polyglot(&out).unwrap().is_none());
        let _ = fs::remove_dir_all(dir);
    }
}
