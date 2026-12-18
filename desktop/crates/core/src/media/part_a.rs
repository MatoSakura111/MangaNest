use super::*;

/// 归档后缀 → kind。**按长后缀优先**（`.tar.gz` 必须排在 `.tar` 前面）。
pub const ARCH_SUFFIX: &[(&str, &str)] = &[
    (".tar.gz", "tar"),
    (".tar.bz2", "tar"),
    (".tar.xz", "tar"),
    (".tgz", "tar"),
    (".tbz2", "tar"),
    (".txz", "tar"),
    (".tar", "tar"),
    (".zip", "zip"),
    (".cbz", "zip"),
    (".rar", "rar"),
    (".cbr", "rar"),
    (".7z", "7z"),
    (".cb7", "7z"),
    (".pdf", "pdf"),
];

/// 认得的图片后缀（小写，带点）。
pub const IMAGE_EXTS: &[&str] = &[
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".apng", ".tif", ".tiff",
];

/// 归档后缀（含复合后缀，如 `.tar.gz`）；不是归档回空串。
pub fn arch_suffix(path: &str) -> &'static str {
    let low = path.to_lowercase();
    for (suf, _) in ARCH_SUFFIX {
        if low.ends_with(suf) {
            return suf;
        }
    }
    ""
}

/// 归档类型：`zip` / `tar` / `rar` / `7z` / `pdf`；不是归档回空串。
pub fn arch_kind(path: &str) -> &'static str {
    let low = path.to_lowercase();
    for (suf, kind) in ARCH_SUFFIX {
        if low.ends_with(suf) {
            return kind;
        }
    }
    ""
}

pub fn is_archive(path: &str) -> bool {
    !arch_kind(path).is_empty()
}

/// 后缀是否算图片。
pub fn is_image_name(name: &str) -> bool {
    let low = name.to_lowercase();
    IMAGE_EXTS
        .iter()
        .any(|e| low.ends_with(e) && low.len() > e.len())
}

/// 自然序的一段。
///
/// ⚠ variant 顺序就是比较优先级：`Text < Num` —— 对应 `(0,0,text)` 与
/// `(1,num,"")`（先比 tag，数字段 tag=1 > 文本段 tag=0）。
/// 所以 `"1"` 排在 `"a"` **后面**，不要"修正"成字母在前。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Seg {
    Text(String),
    Num(u64),
}

/// 自然序键。`0001 / 1 / 2 / 10` → `1, 2, 10`。
pub fn natkey(name: &str) -> Vec<Seg> {
    let s = name.to_lowercase();
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut digits = String::new();

    let flush_text = |buf: &mut String, out: &mut Vec<Seg>| {
        if !buf.is_empty() {
            out.push(Seg::Text(std::mem::take(buf)));
        }
    };
    let flush_num = |digits: &mut String, out: &mut Vec<Seg>| {
        if !digits.is_empty() {
            // 超长数字（> u64）按 saturating 处理：排序意图不变
            out.push(Seg::Num(digits.parse::<u64>().unwrap_or(u64::MAX)));
            digits.clear();
        }
    };

    for ch in s.chars() {
        if ch.is_ascii_digit() {
            flush_text(&mut buf, &mut out);
            digits.push(ch);
        } else {
            flush_num(&mut digits, &mut out);
            buf.push(ch);
        }
    }
    flush_num(&mut digits, &mut out);
    flush_text(&mut buf, &mut out);
    out
}

/// 按自然序比较两个文件名。
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    natkey(a).cmp(&natkey(b))
}

/// 目录里的图片，按自然序。跳过隐藏文件与 macOS 的 `._` 资源叉。
pub fn list_images(folder: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            !name.starts_with('.') && is_image_name(name)
        })
        .collect();
    out.sort_by_cached_key(|p| {
        let an = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        natkey(an)
    });
    out
}

/// 归档里的图片条目名（按自然序）。zip / cbz / tar 走库，rar / 7z 走 bsdtar。
///
/// 读不出来就回空表（**不报错**）：一张坏包不该让整次扫描失败。
pub fn archive_entries(path: &Path) -> Vec<String> {
    let p = path.to_string_lossy();
    let entries = match arch_kind(&p) {
        "zip" => zip_entries(path),
        "tar" => tar_entries(path),
        "rar" | "7z" => bsdtar_entries(path),
        _ => Vec::new(),
    };
    let mut v = entries;
    v.sort_by_cached_key(|a| natkey(a));
    v
}

pub(super) fn zip_entries(path: &Path) -> Vec<String> {
    let Ok(f) = std::fs::File::open(path) else {
        tracing::debug!(path = %path.display(), "zip 打不开");
        return Vec::new();
    };
    let Ok(z) = zip::ZipArchive::new(f) else {
        tracing::debug!(path = %path.display(), "zip 头解析失败");
        return Vec::new();
    };
    let mut out = Vec::new();
    for name in z.file_names() {
        // 目录项与 macOS 资源叉丢掉
        if name.starts_with("__MACOSX/") || name.ends_with('/') {
            continue;
        }
        let base = name.rsplit('/').next().unwrap_or(name);
        if base.starts_with('.') || !is_image_name(base) {
            continue;
        }
        out.push(name.to_string());
    }
    out
}

pub(super) fn tar_entries(path: &Path) -> Vec<String> {
    let Ok(f) = std::fs::File::open(path) else {
        return Vec::new();
    };
    // 现版用 bsdtar 兼容 gz/bz2/xz 的 tar；这里用库解 gz，其余格式退回 bsdtar
    let reader: Box<dyn std::io::Read> = match path
        .to_string_lossy()
        .to_lowercase()
        .as_str()
    {
        p if p.ends_with(".tar.gz") || p.ends_with(".tgz") => {
            match flate2::read::GzDecoder::new(f) {
                d => Box::new(d),
            }
        }
        _ => {
            // 非 gz 的 tar 变体交给 bsdtar，避免为 bz2/xz 再拉两个依赖
            return bsdtar_entries(path);
        }
    };
    let mut ar = tar::Archive::new(reader);
    let mut out = Vec::new();
    if let Ok(entries) = ar.entries() {
        for e in entries.flatten() {
            let Ok(p) = e.path() else { continue };
            let name = p.to_string_lossy().to_string();
            let base = name.rsplit('/').next().unwrap_or(&name);
            if base.starts_with('.') || !is_image_name(base) {
                continue;
            }
            out.push(name);
        }
    }
    out
}

/// `bsdtar -tf`：只列名字。失败回空表。
pub(super) fn bsdtar_entries(path: &Path) -> Vec<String> {
    let tar = if Path::new("C:/Windows/System32/tar.exe").is_file() {
        "C:/Windows/System32/tar.exe"
    } else {
        "tar"
    };
    let out = match std::process::Command::new(tar)
        .arg("-tf")
        .arg(path)
        .creation_flags_no_window()
        .output()
    {
        Ok(o) => o,
        Err(e) => {
            tracing::warn!(path = %path.display(), error = %e, "bsdtar 调不起来");
            return Vec::new();
        }
    };
    if !out.status.success() {
        tracing::debug!(path = %path.display(), "bsdtar 列目录失败");
        return Vec::new();
    }
    // ⚠ 现版按 mbcs(cp936) 解码：UTF-8 会把中文条目名读成乱码
    let text = decode_cp936(&out.stdout);
    text.lines()
        .filter_map(|l| {
            let l = l.trim();
            if l.is_empty() || l.ends_with('/') {
                return None;
            }
            let base = l.rsplit('/').next().unwrap_or(l);
            if base.starts_with('.') || !is_image_name(base) {
                return None;
            }
            Some(l.to_string())
        })
        .collect()
}

/// 读归档里的一个条目；读不出回 `None`（**不报错**：一页坏不该让整本打不开）。
pub fn archive_read(path: &Path, name: &str) -> Option<Vec<u8>> {
    let p = path.to_string_lossy();
    match arch_kind(&p) {
        "zip" => {
            let f = std::fs::File::open(path).ok()?;
            let mut z = zip::ZipArchive::new(f).ok()?;
            let mut e = z.by_name(name).ok()?;
            let mut buf = Vec::with_capacity(e.size() as usize);
            use std::io::Read;
            e.read_to_end(&mut buf).ok()?;
            Some(buf)
        }
        "tar" => {
            let f = std::fs::File::open(path).ok()?;
            let lower = p.to_lowercase();
            let reader: Box<dyn std::io::Read> =
                if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
                    Box::new(flate2::read::GzDecoder::new(f))
                } else {
                    return bsdtar_read(path, name);
                };
            let mut ar = tar::Archive::new(reader);
            for e in ar.entries().ok()? {
                let mut e = e.ok()?;
                if e.path().ok()?.to_string_lossy() == name {
                    let mut buf = Vec::new();
                    use std::io::Read;
                    e.read_to_end(&mut buf).ok()?;
                    return Some(buf);
                }
            }
            None
        }
        "rar" | "7z" => bsdtar_read(path, name),
        _ => None,
    }
}

/// `bsdtar -xOf <包> <条目>`：抽到 stdout。
pub(super) fn bsdtar_read(path: &Path, name: &str) -> Option<Vec<u8>> {
    let tar = if Path::new("C:/Windows/System32/tar.exe").is_file() {
        "C:/Windows/System32/tar.exe"
    } else {
        "tar"
    };
    let out = std::process::Command::new(tar)
        .arg("-xOf")
        .arg(path)
        .arg(name)
        .creation_flags_no_window()
        .output()
        .ok()?;
    if !out.status.success() || out.stdout.is_empty() {
        return None;
    }
    Some(out.stdout)
}

/// 优先按 UTF-8 解码外部程序输出（适配 Win10/11 UTF-8 locale），失败再回退 GBK。
pub(super) fn decode_cp936(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let (s, _, _) = encoding_rs::GBK.decode(bytes);
    s.to_string()
}

/// 极简 PDF 页数：流式分块只数 `/Type /Page`（不含 `/Pages`），避免整本读入内存。
pub fn pdf_pages(path: &Path) -> usize {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(path) else {
        return 0;
    };
    const CHUNK: usize = 64 * 1024;
    const OVERLAP: usize = 24;
    let mut buf = vec![0u8; OVERLAP + CHUNK];
    let mut carry = 0usize;
    let mut n = 0usize;
    loop {
        let Ok(read_n) = f.read(&mut buf[carry..]) else {
            break;
        };
        if read_n == 0 {
            break;
        }
        let len = carry + read_n;
        let scan_end = if read_n == CHUNK { len.saturating_sub(OVERLAP) } else { len };
        let mut i = 0usize;
        while i < scan_end && i + 10 <= len {
            if &buf[i..i + 5] == b"/Type" {
                let mut j = i + 5;
                while j < len && matches!(buf[j], b' ' | b'\t' | b'\r' | b'\n') {
                    j += 1;
                }
                if len > j + 5 && &buf[j..j + 5] == b"/Page" {
                    let next = buf.get(j + 5).copied().unwrap_or(b' ');
                    if next != b's' {
                        n += 1;
                    }
                }
                i = j.max(i + 1);
            } else {
                i += 1;
            }
        }
        if read_n < CHUNK {
            break;
        }
        carry = len - scan_end;
        buf.copy_within(scan_end..len, 0);
    }
    n
}

/// `CREATE_NO_WINDOW`：外部程序不许弹黑框。
trait NoWindow {
    fn creation_flags_no_window(&mut self) -> &mut Self;
}

impl NoWindow for std::process::Command {
    fn creation_flags_no_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            self.creation_flags(CREATE_NO_WINDOW);
        }
        self
    }
}

/// ZIP 本地文件头里我们需要的几个字段。
pub struct ZipLocal {
    pub name: String,
    pub data_start: usize,
    pub compressed: usize,
    pub method: u16,
}

pub(super) fn u16_at(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?))
}

pub(super) fn u32_at(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

/// 解析 ZIP **第一个本地文件头**（只读开头几十字节就够）。
///
/// 为什么不用 `ZipArchive`：它要中央目录（在文件末尾），而我们只想 Range 取开头
/// 一小段就拿出第一页 —— 28 MB 的整包没必要为了封面全下来。
pub fn zip_first_local(head: &[u8]) -> Option<ZipLocal> {
    if u32_at(head, 0)? != 0x0403_4b50 {
        return None;
    }
    let flags = u16_at(head, 6)?;
    let method = u16_at(head, 8)?;
    let compressed = u32_at(head, 18)? as usize;
    let name_len = u16_at(head, 26)? as usize;
    let extra_len = u16_at(head, 28)? as usize;
    // bit 3 = 尺寸写在数据后面的 descriptor 里，本地头里是 0 → 没法按 Range 取
    if flags & 0x08 != 0 || compressed == 0 {
        return None;
    }
    let name_raw = head.get(30..30 + name_len)?;
    let name = String::from_utf8_lossy(name_raw).to_string();
    let data_start = 30 + name_len + extra_len;
    Some(ZipLocal {
        name,
        data_start,
        compressed,
        method,
    })
}

/// raw deflate（zip 的 method 8）解压。
pub fn inflate_raw(data: &[u8]) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    flate2::read::DeflateDecoder::new(data)
        .read_to_end(&mut out)
        .ok()?;
    if out.is_empty() { None } else { Some(out) }
}

/// 从**内存里的 zip/cbz** 取第一张图（整包书封面用）。
///
/// 不落盘：云端整包书只有一个对象，封面要现取；落一次临时文件只为读一张图不值得。
/// 排序走同一个自然序（`1,2,10` 不是 `1,10,2`），否则封面可能是最后一页。
pub fn archive_first_image(data: &[u8]) -> Option<(String, Vec<u8>)> {
    use std::io::Read;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(data)).ok()?;
    let mut names: Vec<String> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|n| is_image_name(n) && !n.ends_with('/'))
        .collect();
    names.sort_by(|a, b| natural_cmp(a, b));
    let first = names.into_iter().next()?;
    let mut f = zip.by_name(&first).ok()?;
    let mut out = Vec::new();
    f.read_to_end(&mut out).ok()?;
    if out.is_empty() { None } else { Some((first, out)) }
}

/// 从 PDF 里抠第一张**内嵌 JPEG**（整包 PDF 书封面用，尽力而为）。
///
/// 只认 `/DCTDecode` 的流（漫画 PDF 绝大多数就是 JPEG 直塞）。找不到就回 `None` ——
/// 没有渲染引擎，宁可不给封面，也不拿一页白板糊弄人。
pub fn pdf_first_jpeg(data: &[u8]) -> Option<Vec<u8>> {
    let needle = b"/DCTDecode";
    let mut at = 0usize;
    while let Some(off) = find_from(data, at, needle) {
        at = off + needle.len();
        let Some(stream_at) = find_from(data, at, b"stream") else { break };
        let mut p = stream_at + b"stream".len();
        // 流数据前必须跟一个 EOL（\r\n 或 \n）
        if data.get(p) == Some(&b'\r') { p += 1; }
        if data.get(p) == Some(&b'\n') { p += 1; }
        let Some(end) = find_from(data, p, b"endstream") else { break };
        let mut raw = &data[p..end];
        while matches!(raw.last(), Some(b'\r' | b'\n')) {
            raw = &raw[..raw.len() - 1];
        }
        if raw.starts_with(&[0xff, 0xd8, 0xff]) && raw.len() > 128 {
            return Some(raw.to_vec());
        }
        at = end;
    }
    None
}

/// PDF 里的一页图片（内嵌流的位置与是否被 Flate 压过）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PdfPage {
    pub off: u64,
    pub len: u64,
    /// `/Filter [/FlateDecode /DCTDecode]`：流是 zlib 包着的 JPEG，
    /// 读出来要先解压（第一本「未來女友」就是这种）
    pub flate: bool,
}

