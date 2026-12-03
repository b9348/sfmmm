//! 图种（JPEG + AES-256 7z）核心。
//!
//! 正式格式的外层是 `[封面 JPEG][7z]`，7z 开启 header encryption：
//! 不输入密码时连文件名、目录结构和条目大小都不可见，只能看到封面。
//! 7z 本体从封面末尾开始；旧 `[封面][AES ZIP]` 和普通 ZIP 仍可读取/还原。
//!
//! 设计约束：
//! - 封面固定为 `assets/polyglot_cover.jpg`，保证每个包的偏移稳定；
//! - 7z 内容与文件头都用 AES-256 加密，密码只存在于客户端二进制；
//! - 还原时写成普通 ZIP（不加密），供现有安装/解压链路继续使用；
//! - 条目路径统一经 `safe_zip_path`，不允许 `..`、盘符、绝对路径。

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use sevenz_rust::lzma::LZMA2Options;
use sevenz_rust::{
    AesEncoderOptions, Error as SevenZError, Password, SevenZArchiveEntry, SevenZReader,
    SevenZWriter,
};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{AesMode, CompressionMethod, ZipArchive, ZipWriter};

use crate::db::subscribe::safe_zip_path;

/// 图种内层容器的固定密码。客户端离线解密必然要把密码编进二进制，
/// 它只用于防“复制直链直接解压”的小白，不是服务端密钥。
pub const PASSWORD: &str = "cxkctraplqMusic";

/// 固定封面。所有新包的 7z 偏移都等于它的长度。
pub const COVER: &[u8] = include_bytes!("../../assets/polyglot_cover.jpg");

/// 7z 文件签名；加密头之后仍保留在文件起始处，用来识别新的内层格式。
const SEVENZ_SIGNATURE: [u8; 6] = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c];

/// 解压总字节上限：外层 20MiB 的压缩包仍可能解出超大内容（zip/7z bomb），
/// 安装/仅下载/拖入还原都走 `restore_zip`，在这里统一兜底。
const MAX_RESTORE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// 打包转换时允许读入内存的解压总量。发布/迁移会把普通 ZIP 的全部条目
/// 读进内存后再写 7z，不能只限制外层压缩包大小，否则压缩炸弹会直接打爆
/// 客户端内存；这里比还原路径的 2GiB 更保守。
const MAX_PACKAGE_UNPACKED_BYTES: u64 = 1024 * 1024 * 1024;
/// 解压条目数上限，避免海量空条目拖垮文件系统。
const MAX_RESTORE_ENTRIES: usize = 200_000;

/// 旧 ZIP 注释里的格式标记；新 7z 不再写注释，该常量只服务历史兼容测试。
const COMMENT_MAGIC: &str = "SFMMMZIP1";

/// 一个待写入容器的条目。测试和小流量工具使用；正式打包仍走流式写入。
#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub data: Vec<u8>,
}

/// 图种元信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolyglotMeta {
    /// 内层容器（7z 或旧 ZIP）在外层文件中的偏移；普通 ZIP 为 0。
    pub zip_offset: u64,
    /// 外层文件总大小。
    pub outer_size: u64,
    /// 内层容器大小。
    pub inner_size: u64,
    /// 内层容器的 SHA-256（十六进制小写）。
    pub inner_hash: String,
    /// 是否带封面。
    pub is_polyglot: bool,
}

/// 还原结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreReport {
    pub entries: usize,
    pub bytes: u64,
}

fn err(context: &str, e: impl std::fmt::Display) -> String {
    format!("{context}: {e}")
}

fn validate_name(raw: &str) -> Result<String, String> {
    let name = raw.replace('\\', "/");
    let safe = safe_zip_path(&name)?;
    if safe.ends_with('/') {
        let dir = safe.trim_end_matches('/');
        if dir.is_empty() {
            return Err(format!("条目路径为空: {raw}"));
        }
        return Ok(format!("{dir}/"));
    }
    Ok(safe)
}

/// ZIP 的结束位置（EOCD + 注释之后），不含 CDN 可能追加的尾部字节。
/// 用于 `file_hash` 和 Range 读取：同一个内层容器被 CDN 追加垃圾后，
/// 结束位置不变，哈希也不变。
pub fn zip_end(path: &Path) -> Result<u64, String> {
    let file_size = fs::metadata(path)
        .map_err(|e| err("读取包大小失败", e))?
        .len();
    let mut file = File::open(path).map_err(|e| err("打开包失败", e))?;
    let tail_len = file_size.min(65_557 + 22 + 32);
    file.seek(SeekFrom::Start(file_size - tail_len))
        .map_err(|e| err("定位 ZIP 尾部失败", e))?;
    let mut tail = vec![0u8; tail_len as usize];
    file.read_exact(&mut tail)
        .map_err(|e| err("读取 ZIP 尾部失败", e))?;

    let archive = ZipArchive::new(File::open(path).map_err(|e| err("打开 ZIP 失败", e))?)
        .map_err(|e| err("读取 ZIP 失败", e))?;
    let comment_len = archive.comment().len();
    let cd_absolute = archive.central_directory_start();

    // 从尾部向前找最后一个结构自洽的 EOCD，避免把尾随垃圾里的伪造签名当真。
    for i in (0..tail.len().saturating_sub(21)).rev() {
        if tail[i..i + 4] != [0x50, 0x4b, 0x05, 0x06] {
            continue;
        }
        let comment_at = u16::from_le_bytes([tail[i + 20], tail[i + 21]]) as usize;
        if comment_at != comment_len {
            continue;
        }
        let cd_offset = u32::from_le_bytes([tail[i + 16], tail[i + 17], tail[i + 18], tail[i + 19]]) as u64;
        if cd_offset != 0xFFFF_FFFF {
            let expected_cd = archive.offset() + cd_offset;
            if expected_cd != cd_absolute {
                continue;
            }
        }
        let abs = file_size - tail_len + i as u64;
        if abs < cd_absolute {
            continue;
        }
        let end = abs + 22 + comment_len as u64;
        if end <= file_size {
            return Ok(end);
        }
    }
    Err(format!(
        "找不到 ZIP 结束位置（{}），文件可能被截断",
        path.display()
    ))
}

/// 内层容器格式。正式格式是 7z；ZIP 只用于读取历史包和旧普通包。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InnerFormat {
    Zip,
    SevenZ,
}

/// 一次格式探测的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerInfo {
    pub format: InnerFormat,
    /// 内层容器在文件中的起始偏移；旧普通 ZIP 为 0。
    pub offset: u64,
    /// 内层容器本身的长度（不含封面和 CDN 追加垃圾）。
    pub inner_size: u64,
    /// 文件总长度。
    pub outer_size: u64,
}

fn has_magic_at(file: &mut File, offset: u64, magic: &[u8]) -> bool {
    let mut buf = vec![0u8; magic.len()];
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return false;
    }
    file.read_exact(&mut buf).is_ok() && buf == magic
}

/// 7z 的精确结束位置：32 字节签名头 + 起始头里记录的
/// `next_header_offset` 与 `next_header_size`。与 ZIP 的 EOCD 一样，
/// 这样 CDN 在文件末尾追加垃圾不会改变 `file_hash`。
fn sevenz_inner_size(path: &Path, offset: u64) -> Result<u64, String> {
    let file_size = fs::metadata(path)
        .map_err(|e| err("读取包大小失败", e))?
        .len();
    let mut file = File::open(path).map_err(|e| err("打开包失败", e))?;
    if !has_magic_at(&mut file, offset, &SEVENZ_SIGNATURE) {
        return Err("文件在该位置不是 7z".to_string());
    }
    file.seek(SeekFrom::Start(offset + 12))
        .map_err(|e| err("定位 7z 起始头失败", e))?;
    let mut start = [0u8; 16];
    file.read_exact(&mut start)
        .map_err(|e| err("读取 7z 起始头失败", e))?;
    let next_offset = u64::from_le_bytes(start[..8].try_into().unwrap());
    let next_size = u64::from_le_bytes(start[8..].try_into().unwrap());
    let inner_size = 32u64
        .checked_add(next_offset)
        .and_then(|v| v.checked_add(next_size))
        .ok_or_else(|| "7z 起始头长度溢出".to_string())?;
    if offset
        .checked_add(inner_size)
        .map(|end| end > file_size)
        .unwrap_or(true)
    {
        return Err(format!(
            "7z 结束位置越界（{} + {} > {}）",
            offset, inner_size, file_size
        ));
    }
    Ok(inner_size)
}

/// 探测文件是普通 ZIP、旧 ZIP 图种，还是新的 7z 图种。
/// 先认 7z 签名，再回退到 ZIP 的 `offset()`，避免把旧格式误判。
pub fn detect_container(path: &Path) -> Result<ContainerInfo, String> {
    let outer_size = fs::metadata(path)
        .map_err(|e| err("读取包大小失败", e))?
        .len();
    let mut file = File::open(path).map_err(|e| err("打开包失败", e))?;

    if has_magic_at(&mut file, 0, &SEVENZ_SIGNATURE) {
        return Ok(ContainerInfo {
            format: InnerFormat::SevenZ,
            offset: 0,
            inner_size: sevenz_inner_size(path, 0)?,
            outer_size,
        });
    }
    if outer_size >= COVER.len() as u64 + SEVENZ_SIGNATURE.len() as u64
        && has_magic_at(&mut file, COVER.len() as u64, &SEVENZ_SIGNATURE)
    {
        return Ok(ContainerInfo {
            format: InnerFormat::SevenZ,
            offset: COVER.len() as u64,
            inner_size: sevenz_inner_size(path, COVER.len() as u64)?,
            outer_size,
        });
    }

    let archive = ZipArchive::new(File::open(path).map_err(|e| err("打开 ZIP 失败", e))?)
        .map_err(|e| format!("不是有效 ZIP 或图种（{}）: {e}", path.display()))?;
    let offset = archive.offset();
    let end = zip_end(path)?;
    if end < offset {
        return Err("ZIP 结束位置小于起始偏移".to_string());
    }
    Ok(ContainerInfo {
        format: InnerFormat::Zip,
        offset,
        inner_size: end - offset,
        outer_size,
    })
}

fn create_new(path: &Path) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| err("创建输出目录失败", e))?;
        }
    }
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| err(&format!("创建输出文件失败（{}）", path.display()), e))
}

fn replace_with_tmp(tmp: &Path, out: &Path) -> Result<(), String> {
    if out.exists() {
        let _ = fs::remove_file(tmp);
        return Err(format!("输出文件已存在，拒绝覆盖: {}", out.display()));
    }
    fs::rename(tmp, out).map_err(|e| {
        let _ = fs::remove_file(tmp);
        err(&format!("重命名输出文件失败（{}）", out.display()), e)
    })
}

fn tmp_path(out: &Path, suffix: &str) -> PathBuf {
    let name = out
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "polyglot".to_string());
    out.with_file_name(format!(".{name}.{suffix}.tmp"))
}

/// 内层容器偏移。普通 ZIP 返回 0；旧 ZIP 图种和新 7z 图种返回封面长度。
/// 保留 `zip_offset` 这个名字是为了兼容既有调用点，实际已同时识别 ZIP/7z。
pub fn zip_offset(path: &Path) -> Result<u64, String> {
    Ok(detect_container(path)?.offset)
}

/// 是否为带封面的图种。`false` 只代表没有封面，仍是可还原的普通 ZIP/7z。
pub fn is_polyglot(path: &Path) -> Result<bool, String> {
    Ok(zip_offset(path)? > 0)
}

/// 普通 ZIP 的条目是否加密（旧版 AES 普通包没有封面，offset 为 0）。
/// `restore_zip` 支持这种包；下载/拖入链路需要先判断，不能把
/// “没有封面”直接当成“未加密、不需要还原”。
pub fn zip_requires_password(path: &Path) -> Result<bool, String> {
    let mut archive = ZipArchive::new(File::open(path).map_err(|e| err("打开 ZIP 失败", e))?)
        .map_err(|e| err("读取 ZIP 失败", e))?;
    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|e| err(&format!("读取 ZIP 条目 {i} 失败"), e))?;
        if entry.encrypted() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 文件在封面长度处是否紧跟着 ZIP 本地文件头或 7z 签名。用于拖入还原时
/// 区分「普通图片被误拖」和「图种尾部损坏」：前者保持静默，后者要提示用户。
pub fn looks_like_polyglot(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else { return false; };
    let offset = COVER.len() as u64;
    if has_magic_at(&mut file, offset, &SEVENZ_SIGNATURE) {
        return true;
    }
    file.seek(SeekFrom::Start(offset)).is_ok()
        && {
            let mut magic = [0u8; 4];
            file.read_exact(&mut magic).is_ok() && magic == [0x50, 0x4b, 0x03, 0x04]
        }
}

/// 读取旧 ZIP 注释（UTF-8）。新 7z 没有可读注释，返回 `None`。
pub fn read_comment(path: &Path) -> Result<Option<String>, String> {
    let info = detect_container(path)?;
    if info.format == InnerFormat::SevenZ {
        return Ok(None);
    }
    let file = File::open(path).map_err(|e| err("打开 ZIP 失败", e))?;
    let archive = ZipArchive::new(file).map_err(|e| err("读取 ZIP 失败", e))?;
    if archive.comment().is_empty() {
        return Ok(None);
    }
    String::from_utf8(archive.comment().to_vec())
        .map(Some)
        .map_err(|e| err("ZIP 注释不是 UTF-8", e))
}

fn comment_with_name(original_name: Option<&str>) -> String {
    match original_name.filter(|s| !s.trim().is_empty()) {
        Some(name) => format!("{COMMENT_MAGIC}:{name}"),
        None => COMMENT_MAGIC.to_string(),
    }
}

/// 写一个 AES-256 7z，文件内容和文件头全部加密。
/// `SevenZWriter` 默认开启 header encryption；这里显式再设一次，
/// 防止未来依赖升级悄悄改默认值后重新暴露文件名。
fn write_7z_with_password(
    entries: &[Entry],
    out: &Path,
    password: &str,
) -> Result<(), String> {
    let tmp = tmp_path(out, "7z");
    let _ = fs::remove_file(&tmp);
    let result = (|| -> Result<(), String> {
        let mut writer = SevenZWriter::create(&tmp)
            .map_err(|e| format!("创建 7z 失败（{}）: {e}", tmp.display()))?;
        // 9 档（7-Zip Ultra 等价）：LZMA2 + 64MiB 字典，压缩率优先。
        let lzma2 = LZMA2Options::with_preset(9);
        writer.set_content_methods(vec![
            AesEncoderOptions::new(Password::from(password)).into(),
            lzma2.into(),
        ]);
        writer.set_encrypt_header(true);

        let mut seen: HashSet<String> = HashSet::new();
        for entry in entries {
            let safe = validate_name(&entry.name)?;
            let key = safe.trim_end_matches('/').to_lowercase();
            if !seen.insert(key) {
                return Err(format!("包内路径重复: {}", entry.name));
            }
            let mut seven_entry = SevenZArchiveEntry::new();
            if safe.ends_with('/') {
                seven_entry.name = safe.trim_end_matches('/').to_string();
                seven_entry.is_directory = true;
                seven_entry.has_stream = false;
                writer
                    .push_archive_entry::<&[u8]>(seven_entry, None)
                    .map_err(|e| format!("写入 7z 目录条目失败: {}: {e}", entry.name))?;
            } else {
                seven_entry.name = safe;
                seven_entry.is_directory = false;
                seven_entry.has_stream = true;
                seven_entry.size = entry.data.len() as u64;
                writer
                    .push_archive_entry(seven_entry, Some(Cursor::new(entry.data.as_slice())))
                    .map_err(|e| format!("写入 7z 条目失败: {}: {e}", entry.name))?;
            }
        }
        let file = writer.finish().map_err(|e| err("完成 7z 失败", e))?;
        drop(file);
        replace_with_tmp(&tmp, out)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// 把封面拼到内层容器前面。内部容器可以是 ZIP（旧兼容）或 7z。
fn append_cover_to_inner(inner_path: &Path, out: &Path) -> Result<PolyglotMeta, String> {
    let tmp = tmp_path(out, "cover");
    let _ = fs::remove_file(&tmp);
    let result = (|| -> Result<PolyglotMeta, String> {
        let info = detect_container(inner_path)?;
        if info.offset != 0 {
            return Err("内层容器已经带封面，不能重复拼接".to_string());
        }
        let mut out_file = create_new(&tmp)?;
        out_file
            .write_all(COVER)
            .map_err(|e| err("写入封面失败", e))?;
        let inner_file = File::open(inner_path).map_err(|e| err("打开内层容器失败", e))?;
        std::io::copy(&mut inner_file.take(info.inner_size), &mut out_file)
            .map_err(|e| err("拼接内层容器失败", e))?;
        out_file.flush().map_err(|e| err("刷新图种失败", e))?;
        drop(out_file);
        replace_with_tmp(&tmp, out)?;
        Ok(PolyglotMeta {
            zip_offset: COVER.len() as u64,
            outer_size: COVER.len() as u64 + info.inner_size,
            inner_size: info.inner_size,
            inner_hash: package_hash(inner_path)?,
            is_polyglot: true,
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// 一步生成正式图种：AES-256 7z（header encryption）后拼封面。
pub fn build_polyglot_7z(entries: &[Entry], out: &Path) -> Result<PolyglotMeta, String> {
    let total_bytes = entries.iter().try_fold(0u64, |sum, entry| {
        sum.checked_add(entry.data.len() as u64)
    });
    let Some(total_bytes) = total_bytes else {
        return Err("条目总大小溢出".to_string());
    };
    if total_bytes > MAX_PACKAGE_UNPACKED_BYTES {
        return Err(format!(
            "条目总大小 {total_bytes} 超过打包上限 {MAX_PACKAGE_UNPACKED_BYTES}"
        ));
    }
    let tmp_inner = tmp_path(out, "inner7z");
    let _ = fs::remove_file(&tmp_inner);
    write_7z_with_password(entries, &tmp_inner, PASSWORD)?;
    let result = append_cover_to_inner(&tmp_inner, out);
    let _ = fs::remove_file(&tmp_inner);
    result
}

fn write_zip_with_password(
    entries: &[Entry],
    original_name: Option<&str>,
    out: &Path,
    password: &str,
) -> Result<(), String> {
    let tmp = tmp_path(out, "zip");
    let _ = fs::remove_file(&tmp);
    match write_zip_with_password_into(entries, original_name, out, password, &tmp) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn write_zip_with_password_into(
    entries: &[Entry],
    original_name: Option<&str>,
    out: &Path,
    password: &str,
    tmp: &Path,
) -> Result<(), String> {
    let file = create_new(tmp)?;
    let mut writer = ZipWriter::new(file);
    writer.set_comment(comment_with_name(original_name));

    let mut seen: HashSet<String> = HashSet::new();
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .with_aes_encryption(AesMode::Aes256, password);
    let dir_options = SimpleFileOptions::default();

    for entry in entries {
        let safe = validate_name(&entry.name)?;
        let key = safe.trim_end_matches('/').to_lowercase();
        if !seen.insert(key) {
            return Err(format!("包内路径重复: {}", entry.name));
        }
        if safe.ends_with('/') {
            writer
                .add_directory(safe.trim_end_matches('/'), dir_options)
                .map_err(|e| err(&format!("写入目录条目失败: {}", entry.name), e))?;
            continue;
        }
        writer
            .start_file(&safe, options)
            .map_err(|e| err(&format!("写入 ZIP 条目失败: {}", entry.name), e))?;
        writer
            .write_all(&entry.data)
            .map_err(|e| err(&format!("写入 ZIP 内容失败: {}", entry.name), e))?;
    }
    writer.finish().map_err(|e| err("完成 ZIP 失败", e))?;
    replace_with_tmp(tmp, out)
}

/// 生成加密 ZIP（没有封面）。旧普通 ZIP 迁移时用。
pub fn build_encrypted_zip(
    entries: &[Entry],
    original_name: Option<&str>,
    out: &Path,
) -> Result<PolyglotMeta, String> {
    write_zip_with_password(entries, original_name, out, PASSWORD)?;
    let inner_size = zip_end(out)?;
    Ok(PolyglotMeta {
        zip_offset: 0,
        outer_size: inner_size,
        inner_size,
        inner_hash: package_hash(out)?,
        is_polyglot: false,
    })
}

/// 把普通 ZIP 前面拼上封面，生成图种。
pub fn append_cover_to_zip(zip_path: &Path, out: &Path) -> Result<PolyglotMeta, String> {
    let tmp = tmp_path(out, "cover");
    let _ = fs::remove_file(&tmp);
    match append_cover_into(zip_path, out, &tmp) {
        Ok(meta) => Ok(meta),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn append_cover_into(zip_path: &Path, out: &Path, tmp: &Path) -> Result<PolyglotMeta, String> {
    let mut out_file = create_new(tmp)?;
    out_file
        .write_all(COVER)
        .map_err(|e| err("写入封面失败", e))?;
    let inner_size = zip_end(zip_path)?;
    let mut zip_file = File::open(zip_path).map_err(|e| err("打开内层 ZIP 失败", e))?;
    zip_file
        .seek(SeekFrom::Start(0))
        .map_err(|e| err("定位内层 ZIP 失败", e))?;
    std::io::copy(&mut zip_file.take(inner_size), &mut out_file)
        .map_err(|e| err("拼接 ZIP 失败", e))?;
    out_file.flush().map_err(|e| err("刷新图种失败", e))?;
    drop(out_file);
    replace_with_tmp(tmp, out)?;

    let outer_size = COVER.len() as u64 + inner_size;
    Ok(PolyglotMeta {
        zip_offset: COVER.len() as u64,
        outer_size,
        inner_size,
        inner_hash: package_hash(zip_path)?,
        is_polyglot: true,
    })
}

/// 旧版图种：AES ZIP + 封面。只用于历史格式回归，不再作为正式打包路径。
pub fn build_legacy_polyglot_zip(
    entries: &[Entry],
    original_name: Option<&str>,
    out: &Path,
) -> Result<PolyglotMeta, String> {
    let tmp_zip = tmp_path(out, "inner");
    let _ = fs::remove_file(&tmp_zip);
    write_zip_with_password(entries, original_name, &tmp_zip, PASSWORD)?;
    let result = append_cover_to_zip(&tmp_zip, out);
    let _ = fs::remove_file(&tmp_zip);
    result
}

/// 内层容器的 SHA-256；普通 ZIP/7z 就是整个内层容器。
/// 迁移旧包时用它确认“解出来的容器和原字节完全一致”。
pub fn package_hash(path: &Path) -> Result<String, String> {
    let info = detect_container(path)?;
    let mut file = File::open(path).map_err(|e| err("打开包失败", e))?;
    file.seek(SeekFrom::Start(info.offset))
        .map_err(|e| err("定位内层容器失败", e))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file.take(info.inner_size), &mut hasher)
        .map_err(|e| err("读取包失败", e))?;
    Ok(hex::encode(hasher.finalize()))
}

/// 把现有普通 ZIP 重打成“AES-256 7z + 文件名加密 + 封面”的图种。
/// 用于旧包迁移和发布端：先保留原包的条目/目录，再统一加密。
pub fn encrypt_plain_zip_to_polyglot_7z(
    src: &Path,
    out: &Path,
) -> Result<PolyglotMeta, String> {
    let mut archive = ZipArchive::new(File::open(src).map_err(|e| err("打开普通 ZIP 失败", e))?)
        .map_err(|e| err("读取普通 ZIP 失败", e))?;
    if archive.offset() > 0 {
        return Err("源文件已经是图种，不是普通 ZIP".to_string());
    }
    if archive.len() > MAX_RESTORE_ENTRIES {
        return Err(format!(
            "源包条目数超过上限（{} > {MAX_RESTORE_ENTRIES}）",
            archive.len()
        ));
    }
    let mut entries = Vec::with_capacity(archive.len());
    let mut total_bytes = 0u64;
    for i in 0..archive.len() {
        let (mut name, is_dir, declared_size) = {
            let raw = archive
                .by_index_raw(i)
                .map_err(|e| err("读取普通 ZIP 条目失败", e))?;
            (raw.name().to_string(), raw.is_dir(), raw.size())
        };
        if is_dir {
            if !name.ends_with('/') {
                name.push('/');
            }
            entries.push(Entry {
                name,
                data: Vec::new(),
            });
            continue;
        }
        let remaining = MAX_PACKAGE_UNPACKED_BYTES.saturating_sub(total_bytes);
        if declared_size > remaining {
            return Err(format!(
                "源包解压内容超过上限（{name} 声明 {declared_size} 字节，剩余额度 {remaining}）"
            ));
        }
        let mut data = Vec::new();
        let file = archive
            .by_index(i)
            .map_err(|e| err(&format!("读取普通 ZIP 条目失败: {name}"), e))?;
        file.take(remaining + 1)
            .read_to_end(&mut data)
            .map_err(|e| err(&format!("读取普通 ZIP 条目内容失败: {name}"), e))?;
        if data.len() as u64 > remaining {
            return Err(format!(
                "源包解压内容超过上限（{name} 实际超过剩余额度 {remaining}）"
            ));
        }
        total_bytes += data.len() as u64;
        entries.push(Entry { name, data });
    }
    build_polyglot_7z(&entries, out)
}

/// 把图种/普通容器还原成不加密的普通 ZIP。
///
/// `out` 必须不存在；成功前只写临时文件，失败会清理临时文件。
pub fn restore_zip(src: &Path, out: &Path) -> Result<RestoreReport, String> {
    let tmp = tmp_path(out, "restore");
    let _ = fs::remove_file(&tmp);
    let info = match detect_container(src) {
        Ok(info) => info,
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
    };
    let result = match info.format {
        InnerFormat::SevenZ => restore_7z_into(src, &info, out, &tmp),
        InnerFormat::Zip => restore_zip_into(src, out, &tmp),
    };
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn map_7z_password_err(context: &str, e: SevenZError) -> String {
    let text = e.to_string();
    let looks_like_password = matches!(
        &e,
        SevenZError::PasswordRequired
            | SevenZError::MaybeBadPassword(_)
            | SevenZError::ChecksumVerificationFailed
            | SevenZError::NextHeaderCrcMismatch
    ) || text.to_ascii_lowercase().contains("password")
        // sevenz-rust 在错误密码下有时会把解密后的垃圾头当普通头继续解析，
        // 最终报 `first byte is 0` / `Corrupted input data` 之类的格式错误；
        // 对用户按密码/损坏归类，避免只看到内部解码错误。
        || text.contains("first byte is 0")
        || text.contains("Corrupted input data");
    if looks_like_password {
        return format!(
            "{context}：密码不匹配或包已损坏，无法读取加密的 7z 文件头: {text}"
        );
    }
    format!("{context}: {e}")
}

/// 新格式还原：剥掉封面，打开 header-encrypted 7z，再把每个条目写成普通 ZIP。
fn restore_7z_into(
    src: &Path,
    info: &ContainerInfo,
    out: &Path,
    tmp: &Path,
) -> Result<RestoreReport, String> {
    if info.offset != COVER.len() as u64 && info.offset != 0 {
        return Err(format!("不支持的 7z 图种偏移: {}", info.offset));
    }
    let inner_tmp = tmp_path(out, "inner7z");
    let _ = fs::remove_file(&inner_tmp);
    let result = (|| -> Result<RestoreReport, String> {
        let mut source = File::open(src).map_err(|e| err("打开源包失败", e))?;
        source
            .seek(SeekFrom::Start(info.offset))
            .map_err(|e| err("定位源包 7z 失败", e))?;
        let mut inner = create_new(&inner_tmp)?;
        std::io::copy(&mut source.take(info.inner_size), &mut inner)
            .map_err(|e| err("剥离封面失败", e))?;
        inner.flush().map_err(|e| err("刷新内层 7z 失败", e))?;
        drop(inner);

        let mut reader = SevenZReader::open(&inner_tmp, Password::from(PASSWORD))
            .map_err(|e| map_7z_password_err("读取 7z 失败", e))?;
        let mut writer = ZipWriter::new(create_new(tmp)?);
        let plain = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let dir_options = SimpleFileOptions::default();
        let mut seen: HashSet<String> = HashSet::new();
        let mut files = 0usize;
        let mut bytes = 0u64;
        let mut entry_count = 0usize;

        let mut walk = |entry: &SevenZArchiveEntry, reader: &mut dyn Read| -> Result<bool, SevenZError> {
            entry_count += 1;
            if entry_count > MAX_RESTORE_ENTRIES {
                return Err(SevenZError::other(format!(
                    "源包条目数超过上限（>{MAX_RESTORE_ENTRIES}）"
                )));
            }
            let safe = validate_name(entry.name()).map_err(SevenZError::other)?;
            let key = safe.trim_end_matches('/').to_lowercase();
            if !seen.insert(key) {
                return Err(SevenZError::other(format!(
                    "源包条目路径重复: {}",
                    entry.name()
                )));
            }
            if entry.is_directory() {
                writer
                    .add_directory(safe.trim_end_matches('/'), dir_options)
                    .map_err(|e| {
                        SevenZError::other(format!("写入目录条目失败（{}）: {e}", entry.name()))
                    })?;
                return Ok(true);
            }
            let remaining = MAX_RESTORE_BYTES.saturating_sub(bytes);
            if entry.size() > remaining {
                return Err(SevenZError::other(format!(
                    "还原内容超过上限（{} 声明 {}，剩余额度 {remaining}）",
                    entry.name(),
                    entry.size()
                )));
            }
            writer
                .start_file(&safe, plain)
                .map_err(|e| SevenZError::other(format!("写入条目失败（{}）: {e}", entry.name())))?;
            let copied = std::io::copy(&mut reader.take(remaining + 1), &mut writer)
                .map_err(|e| SevenZError::other(format!("解出条目失败（{}）: {e}", entry.name())))?;
            if copied > remaining {
                return Err(SevenZError::other(format!(
                    "还原内容超过上限（{}）",
                    entry.name()
                )));
            }
            files += 1;
            bytes += copied;
            Ok(true)
        };

        reader
            .for_each_entries(|entry, reader| walk(entry, reader))
            .map_err(|e| map_7z_password_err("解压 7z 失败", e))?;
        writer.finish().map_err(|e| err("完成还原 ZIP 失败", e))?;
        replace_with_tmp(tmp, out)?;
        Ok(RestoreReport { entries: files, bytes })
    })();
    if result.is_err() {
        let _ = fs::remove_file(&inner_tmp);
    }
    let _ = fs::remove_file(&inner_tmp);
    result
}

fn restore_zip_into(src: &Path, out: &Path, tmp: &Path) -> Result<RestoreReport, String> {
    let mut archive = ZipArchive::new(File::open(src).map_err(|e| err("打开源包失败", e))?)
        .map_err(|e| err("读取源包失败", e))?;
    let mut writer = ZipWriter::new(create_new(tmp)?);
    let plain = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let dir_options = SimpleFileOptions::default();
    let mut seen: HashSet<String> = HashSet::new();
    let mut files = 0usize;
    let mut bytes = 0u64;
    if archive.len() > MAX_RESTORE_ENTRIES {
        let _ = fs::remove_file(tmp);
        return Err(format!(
            "源包条目数超过上限（{} > {MAX_RESTORE_ENTRIES}）",
            archive.len()
        ));
    }

    for i in 0..archive.len() {
        let (name, is_dir, mode, declared_size) = {
            let raw = archive
                .by_index_raw(i)
                .map_err(|e| err("读取源包条目失败", e))?;
            (
                raw.name().to_string(),
                raw.is_dir(),
                raw.unix_mode(),
                raw.size(),
            )
        };
        let safe = validate_name(&name)?;
        let key = safe.trim_end_matches('/').to_lowercase();
        if !seen.insert(key) {
            let _ = fs::remove_file(tmp);
            return Err(format!("源包条目路径重复: {name}"));
        }
        if is_dir {
            writer
                .add_directory(safe.trim_end_matches('/'), dir_options)
                .map_err(|e| err(&format!("写入目录条目失败: {name}"), e))?;
            continue;
        }
        let remaining = MAX_RESTORE_BYTES.saturating_sub(bytes);
        if declared_size > remaining {
            let _ = fs::remove_file(tmp);
            return Err(format!(
                "还原内容超过上限（{name} 声明 {declared_size}，剩余额度 {remaining}）"
            ));
        }

        let mut options = plain;
        if let Some(mode) = mode {
            options = options.unix_permissions(mode);
        }
        writer
            .start_file(&safe, options)
            .map_err(|e| err(&format!("写入条目失败: {name}"), e))?;
        let mut entry = archive
            .by_index_decrypt(i, PASSWORD.as_bytes())
            .map_err(|e| map_decrypt_err(&name, e))?;
        let copied = std::io::copy(&mut entry.by_ref().take(remaining + 1), &mut writer)
            .map_err(|e| err(&format!("解出条目失败: {name}"), e))?;
        if copied > remaining {
            let _ = fs::remove_file(tmp);
            return Err(format!("还原内容超过上限（{name}）"));
        }
        files += 1;
        bytes += copied;
    }
    writer.finish().map_err(|e| err("完成还原 ZIP 失败", e))?;
    replace_with_tmp(tmp, out)?;
    Ok(RestoreReport { entries: files, bytes })
}

fn map_decrypt_err(name: &str, e: zip::result::ZipError) -> String {
    let text = e.to_string();
    if text.to_ascii_lowercase().contains("password") {
        return format!(
            "解压失败：密码不匹配（{}），包可能被旧密码加密或已损坏: {e}",
            name
        );
    }
    format!("解压条目失败（{name}）: {e}")
}

#[tauri::command(rename_all = "snake_case")]
pub async fn db_restore_polyglot_drop(
    paths: Vec<String>,
) -> Result<crate::db::ApiResponse, String> {
    tokio::task::spawn_blocking(move || db_restore_polyglot_drop_blocking(paths))
        .await
        .map_err(|e| format!("拖入还原任务失败: {e}"))?
}

fn db_restore_polyglot_drop_blocking(
    paths: Vec<String>,
) -> Result<crate::db::ApiResponse, String> {
    let mut items = Vec::new();
    let mut errors = Vec::new();
    for raw in paths {
        let input = PathBuf::from(&raw);
        if !input.is_file() {
            errors.push(format!("{raw}: 不是文件"));
            continue;
        }
        let offset = match zip_offset(&input) {
            Ok(offset) => offset,
            Err(e) => {
                if crate::db::polyglot::looks_like_polyglot(&input) {
                    errors.push(format!("{raw}: 图种已损坏（{e}）"));
                } else {
                    errors.push(format!("{raw}: 不是可识别的图种容器（{e}）"));
                }
                continue;
            }
        };
        if offset == 0 {
            // 没有封面不等于没有加密：旧版 AES 普通 ZIP 同样需要先还原成
            // 无密码 ZIP；只有真正未加密的普通 ZIP/7z 才提示不需要解密。
            match zip_requires_password(&input) {
                Ok(false) => {
                    errors.push(format!("{raw}: 这是普通 ZIP/7z，不需要解密"));
                    continue;
                }
                Ok(true) => {}
                Err(e) => {
                    errors.push(format!("{raw}: 无法判断 ZIP 是否加密（{e}）"));
                    continue;
                }
            }
        }
        let stem = input
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "mod".to_string());
        let stem = stem.strip_suffix(".polyglot").unwrap_or(&stem).to_string();
        let parent = input.parent().unwrap_or_else(|| Path::new("."));
        let mut output = parent.join(format!("{stem}.zip"));
        if output.exists() {
            // 不覆盖已有普通 ZIP；`foo_restored.zip` 也被占用时继续加序号，
            // 避免用户连续拖入同一个包时第二次直接失败。
            let mut seq = 1u32;
            loop {
                let suffix = if seq == 1 { String::new() } else { seq.to_string() };
                output = parent.join(format!("{stem}_restored{suffix}.zip"));
                if !output.exists() {
                    break;
                }
                seq += 1;
            }
        }
        match restore_zip(&input, &output) {
            Ok(report) => items.push(serde_json::json!({
                "input": raw,
                "output": output.to_string_lossy(),
                "entries": report.entries,
                "bytes": report.bytes,
            })),
            Err(e) => errors.push(format!("{raw}: {e}")),
        }
    }
    Ok(crate::db::ApiResponse::ok_val(
        serde_json::json!({ "items": items, "errors": errors }),
        "图种已还原",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sfmmm-polyglot-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn read_zip(path: &Path) -> Vec<(String, Vec<u8>)> {
        let mut archive = ZipArchive::new(File::open(path).unwrap()).unwrap();
        let mut out = Vec::new();
        for i in 0..archive.len() {
            let mut f = archive.by_index(i).unwrap();
            if f.is_dir() {
                continue;
            }
            let mut data = Vec::new();
            f.read_to_end(&mut data).unwrap();
            out.push((f.name().to_string(), data));
        }
        out
    }

    fn strip_inner(src: &Path, dst: &Path) {
        let info = detect_container(src).unwrap();
        let bytes = fs::read(src).unwrap();
        fs::write(
            dst,
            &bytes[info.offset as usize..(info.offset + info.inner_size) as usize],
        )
        .unwrap();
    }

    fn read_7z(path: &Path) -> Vec<(String, Vec<u8>)> {
        let mut reader = SevenZReader::open(path, Password::from(PASSWORD)).unwrap();
        let mut out = Vec::new();
        reader
            .for_each_entries(|entry, reader| {
                if !entry.is_directory() {
                    let mut data = Vec::new();
                    reader.read_to_end(&mut data).unwrap();
                    out.push((entry.name().to_string(), data));
                }
                Ok(true)
            })
            .unwrap();
        out
    }

    fn hash_map(files: &[(String, Vec<u8>)]) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = files
            .iter()
            .map(|(name, data)| {
                let mut hasher = Sha256::new();
                hasher.update(data);
                (name.clone(), hex::encode(hasher.finalize()))
            })
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    #[test]
    fn plain_zip_can_be_migrated_to_polyglot() {
        let dir = temp_dir("migrate");
        let plain = dir.join("plain.zip");
        {
            let file = File::create(&plain).unwrap();
            let mut writer = ZipWriter::new(file);
            writer
                .start_file("CustomMissions/old/a.txt", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"old-content").unwrap();
            writer
                .add_directory("CustomMissions/old/empty", SimpleFileOptions::default())
                .unwrap();
            writer.finish().unwrap();
        }
        let poly = dir.join("migrated.polyglot.jpg");
        let meta = encrypt_plain_zip_to_polyglot_7z(&plain, &poly).unwrap();
        assert!(meta.is_polyglot);
        assert_eq!(zip_offset(&poly).unwrap(), COVER.len() as u64);
        let restored = dir.join("restored.zip");
        let report = restore_zip(&poly, &restored).unwrap();
        assert_eq!(report.entries, 1);
        let files = read_zip(&restored);
        assert_eq!(files[0].0, "CustomMissions/old/a.txt");
        assert_eq!(files[0].1, b"old-content");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn single_file_polyglot_encrypts_header() {
        let dir = temp_dir("single-header");
        let poly = dir.join("single.polyglot.jpg");
        build_polyglot_7z(
            &[Entry {
                name: "ClothLimitUnlocker.dll".into(),
                data: b"secret".to_vec(),
            }],
            &poly,
        )
        .unwrap();
        let inner = dir.join("single.7z");
        strip_inner(&poly, &inner);
        let bytes = fs::read(&inner).unwrap();
        assert!(
            SevenZReader::new(
                Cursor::new(bytes.as_slice()),
                bytes.len() as u64,
                Password::empty()
            )
            .is_err(),
            "单文件包的 7z 文件头也必须对空密码不可读"
        );
        let files = read_7z(&inner);
        assert_eq!(files[0].0, "ClothLimitUnlocker.dll");
        assert_eq!(files[0].1, b"secret");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn plain_zip_without_password_restores() {
        let dir = temp_dir("plain-no-password");
        let out = dir.join("plain.zip");
        {
            let file = File::create(&out).unwrap();
            let mut writer = ZipWriter::new(file);
            writer
                .start_file("a.txt", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"plain").unwrap();
            writer.finish().unwrap();
        }
        assert_eq!(zip_offset(&out).unwrap(), 0);
        assert!(!zip_requires_password(&out).unwrap());
        let restored = dir.join("restored.zip");
        let report = restore_zip(&out, &restored).unwrap();
        assert_eq!(report.entries, 1);
        let files = read_zip(&restored);
        assert_eq!(files[0].0, "a.txt");
        assert_eq!(files[0].1, b"plain");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn truncated_polyglot_is_rejected_without_panic() {
        let dir = temp_dir("truncated");
        let poly = dir.join("broken.polyglot.jpg");
        build_polyglot_7z(
            &[Entry {
                name: "a.txt".into(),
                data: b"payload".to_vec(),
            }],
            &poly,
        )
        .unwrap();
        let mut bytes = fs::read(&poly).unwrap();
        bytes.truncate(bytes.len() - 10);
        fs::write(&poly, &bytes).unwrap();
        let err = restore_zip(&poly, &dir.join("restored.zip")).unwrap_err();
        assert!(
            err.contains("失败") || err.contains("截断") || err.contains("越界"),
            "{err}"
        );
        assert!(!dir.join("restored.zip").exists());
        assert!(!dir.join(".restored.zip.restore.tmp").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn cover_is_valid_jpeg_and_size_is_stable() {
        assert_eq!(COVER.len(), 5_988);
        assert_eq!(&COVER[..3], &[0xFF, 0xD8, 0xFF]);
        assert_eq!(&COVER[COVER.len() - 2..], &[0xFF, 0xD9]);
    }

    #[test]
    fn polyglot_roundtrip_preserves_files_and_offsets() {
        let dir = temp_dir("roundtrip");
        let entries = vec![
            Entry {
                name: "CustomMissions/demo/mission.code".into(),
                data: b"mission=1\n".to_vec(),
            },
            Entry {
                name: "CustomMissions/demo/readme.txt".into(),
                data: "中文说明".as_bytes().to_vec(),
            },
            Entry {
                name: "CustomMissions/demo/assets/字符串.txt".into(),
                data: b"unicode path".to_vec(),
            },
            Entry {
                name: "CustomMissions/demo/empty".into(),
                data: Vec::new(),
            },
            Entry {
                name: "CustomMissions/demo/sub/".into(),
                data: Vec::new(),
            },
        ];
        let poly = dir.join("demo.polyglot.jpg");
        let meta = build_polyglot_7z(&entries, &poly).unwrap();
        assert!(meta.is_polyglot);
        assert_eq!(meta.zip_offset, COVER.len() as u64);
        assert_eq!(meta.outer_size, COVER.len() as u64 + meta.inner_size);
        assert!(meta.outer_size > meta.inner_size);
        assert_eq!(
            detect_container(&poly).unwrap().format,
            InnerFormat::SevenZ
        );

        assert_eq!(zip_offset(&poly).unwrap(), COVER.len() as u64);
        assert!(is_polyglot(&poly).unwrap());
        assert_eq!(read_comment(&poly).unwrap(), None);

        // 7z 文件头也必须加密：空密码无法连条目列表都读出来。
        let inner = dir.join("inner.7z");
        strip_inner(&poly, &inner);
        assert!(SevenZReader::open(&inner, Password::empty()).is_err());
        let inner_files = read_7z(&inner);
        assert_eq!(inner_files.len(), 4); // 目录条目不读
        for expected in &entries {
            if expected.name.ends_with('/') {
                continue;
            }
            let found = inner_files
                .iter()
                .find(|(name, _)| name == &expected.name)
                .unwrap_or_else(|| panic!("missing entry {}", expected.name));
            assert_eq!(&found.1, &expected.data, "entry {}", expected.name);
        }
        let source_files: Vec<(String, Vec<u8>)> = entries
            .iter()
            .filter(|e| !e.name.ends_with('/'))
            .map(|e| (e.name.clone(), e.data.clone()))
            .collect();
        assert_eq!(hash_map(&source_files), hash_map(&inner_files));

        let restored = dir.join("restored.zip");
        let report = restore_zip(&poly, &restored).unwrap();
        assert_eq!(report.entries, 4);
        assert!(report.bytes > 0);
        assert_eq!(zip_offset(&restored).unwrap(), 0);

        let plain = read_zip(&restored);
        assert_eq!(plain.len(), 4);
        for (name, data) in &plain {
            let expected = entries
                .iter()
                .find(|e| e.name == *name)
                .ok_or_else(|| format!("unexpected entry {name}"))
                .unwrap();
            assert_eq!(data, &expected.data, "entry {name}");
        }
        assert_eq!(hash_map(&source_files), hash_map(&plain));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn old_plain_zip_is_offset_zero_and_restorable() {
        let dir = temp_dir("plain");
        let out = dir.join("old.zip");
        build_encrypted_zip(
            &[Entry {
                name: "CustomMissions/old/a.txt".into(),
                data: b"old".to_vec(),
            }],
            Some("old.zip"),
            &out,
        )
        .unwrap();
        assert_eq!(zip_offset(&out).unwrap(), 0);
        assert!(!is_polyglot(&out).unwrap());
        assert!(zip_requires_password(&out).unwrap());
        let restored = dir.join("restored.zip");
        restore_zip(&out, &restored).unwrap();
        assert_eq!(zip_offset(&restored).unwrap(), 0);
        let plain = read_zip(&restored);
        assert_eq!(plain.len(), 1);
        assert_eq!(plain[0].0, "CustomMissions/old/a.txt");
        assert_eq!(plain[0].1, b"old");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn wrong_password_is_reported_as_password_error() {
        let dir = temp_dir("wrong-password");
        let out = dir.join("wrong.7z");
        write_7z_with_password(
            &[Entry {
                name: "a.txt".into(),
                data: b"secret".to_vec(),
            }],
            &out,
            "bad-password",
        )
        .unwrap();
        let err = restore_zip(&out, &dir.join("restored.zip")).unwrap_err();
        assert!(err.contains("密码"), "{err}");
        assert!(!dir.join(".restored.zip.restore.tmp").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn legacy_polyglot_zip_is_still_readable() {
        let dir = temp_dir("legacy-polyglot");
        let poly = dir.join("legacy.polyglot.jpg");
        let meta = build_legacy_polyglot_zip(
            &[Entry {
                name: "a.txt".into(),
                data: b"legacy".to_vec(),
            }],
            Some("legacy.zip"),
            &poly,
        )
        .unwrap();
        assert_eq!(detect_container(&poly).unwrap().format, InnerFormat::Zip);
        let restored = dir.join("restored.zip");
        restore_zip(&poly, &restored).unwrap();
        let files = read_zip(&restored);
        assert_eq!(files[0].0, "a.txt");
        assert_eq!(files[0].1, b"legacy");
        assert_eq!(package_hash(&poly).unwrap(), meta.inner_hash);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn trailing_garbage_does_not_change_inner_offset_or_hash() {
        let dir = temp_dir("trailing");
        let poly = dir.join("demo.polyglot.jpg");
        let meta = build_polyglot_7z(
            &[Entry {
                name: "a.txt".into(),
                data: b"payload".to_vec(),
            }],
            &poly,
        )
        .unwrap();
        let original_hash = meta.inner_hash.clone();
        let mut bytes = fs::read(&poly).unwrap();
        bytes.extend_from_slice(b"\r\n<CDN-added garbage>");
        fs::write(&poly, &bytes).unwrap();
        assert_eq!(zip_offset(&poly).unwrap(), COVER.len() as u64);
        assert_eq!(package_hash(&poly).unwrap(), original_hash);
        let restored = dir.join("restored.zip");
        restore_zip(&poly, &restored).unwrap();
        assert_eq!(zip_offset(&restored).unwrap(), 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn path_traversal_is_rejected_before_writing() {
        let dir = temp_dir("traversal");
        let out = dir.join("bad.polyglot.jpg");
        let err = build_polyglot_7z(
            &[Entry {
                name: "../evil.txt".into(),
                data: b"x".to_vec(),
            }],
            &out,
        )
        .unwrap_err();
        assert!(err.contains(".."), "{err}");
        assert!(!out.exists());
        let _ = fs::remove_dir_all(dir);
    }
}
