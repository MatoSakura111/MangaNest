//! 动画封面：本地提取（同目录图 / mkv 附件 / mp4 covr）与缩放。
//!
//! 现版 `anime_covers.cover_bytes` 的口径，**本地优先**：同目录图片 → 视频内嵌；
//! 都没有才去 Bangumi（网络那部分在 server 侧，见 `anime_covers.rs`）。
//!
//! 为什么要自己做 mkv 解析：mpv/PotPlayer 能显示封面，但浏览器拿不到"文件里的图"。
//! 只走必要的 EBML 路径（Segment → Attachments → AttachedFile），
//! **绝不递归进 Cluster** —— 那里是几个 GB 的帧数据，进去一次页面就卡死。

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// 同目录里常见的封面名（AutoBangumi / 手动整理 / 发布组附带都在这几档）。
const COVER_FILES: &[&str] = &[
    "cover.jpg",
    "poster.jpg",
    "folder.jpg",
    "fanart.jpg",
    "thumb.jpg",
    "cover.png",
    "poster.png",
    "folder.png",
];

/// 图片魔数判定。返回 mime；不是图片回空串（**不许拿坏数据当封面**）。
pub fn is_image(blob: &[u8]) -> &'static str {
    if blob.len() < 512 {
        return "";
    }
    if blob.starts_with(&[0xff, 0xd8, 0xff]) {
        return "image/jpeg";
    }
    if blob.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png";
    }
    if blob.len() >= 12 && &blob[..4] == b"RIFF" && &blob[8..12] == b"WEBP" {
        return "image/webp";
    }
    ""
}

/// 缓存键（blake2b-64 十六进制）。
///
/// 同一个缓存目录下文件名**必须稳定** —— 否则同一张封面会被解析两遍、缓存两份。
pub fn cache_key(parts: &str) -> String {
    use blake2::digest::{consts::U8, Digest};
    use blake2::Blake2b;
    let mut h = Blake2b::<U8>::new();
    h.update(parts.as_bytes());
    format!("{:x}", h.finalize())
}

/// 与视频同名的图片 / 同目录的封面文件。
fn try_sidecar(video: &Path) -> Option<Vec<u8>> {
    let dir = video.parent()?;
    let stem = video.file_stem()?.to_string_lossy().to_string();
    for ext in [".jpg", ".png", ".jpeg", ".webp"] {
        let p = dir.join(format!("{stem}{ext}"));
        if let Ok(blob) = std::fs::read(&p) {
            if !is_image(&blob).is_empty() {
                return Some(blob);
            }
        }
    }
    for name in COVER_FILES {
        let p = dir.join(name);
        if let Ok(blob) = std::fs::read(&p) {
            if !is_image(&blob).is_empty() {
                return Some(blob);
            }
        }
    }
    None
}

/// EBML 变长整数。`keep_marker=true` 用于元素 id（要保留长度位），
/// false 用于 size（去掉长度位）。
fn ebml_vint<R: Read>(f: &mut R, keep_marker: bool) -> Option<(u64, usize)> {
    let mut one = [0u8; 1];
    f.read_exact(&mut one).ok()?;
    let first = one[0];
    if first == 0 {
        return None;
    }
    let mut mask = 0x80u8;
    let mut length = 1usize;
    while first & mask == 0 {
        mask >>= 1;
        length += 1;
    }
    if length > 8 {
        return None;
    }
    let mut data = vec![0u8; length - 1];
    f.read_exact(&mut data).ok()?;
    let mut val = if keep_marker {
        first as u64
    } else {
        (first & (mask - 1)) as u64
    };
    for b in data {
        val = (val << 8) | b as u64;
    }
    Some((val, length))
}

/// mkv 附件里的 cover.jpg。
pub fn mkv_cover(path: &Path) -> Option<Vec<u8>> {
    const SEGMENT: u64 = 0x1853_8067;
    const ATTACHMENTS: u64 = 0x1941_A469;
    const ATTACHED_FILE: u64 = 0x61A7;
    const FILE_NAME: u64 = 0x466E;
    const FILE_DATA: u64 = 0x465C;

    let mut f = std::fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let mut head = [0u8; 4];
    f.read_exact(&mut head).ok()?;
    if head != [0x1A, 0x45, 0xDF, 0xA3] {
        return None;
    }
    while f.stream_position().ok()? < size {
        let start = f.stream_position().ok()?;
        let (eid, n1) = ebml_vint(&mut f, true)?;
        if n1 == 0 {
            break;
        }
        let (esize, _n2) = ebml_vint(&mut f, false)?;
        let body = f.stream_position().ok()?;
        if eid == SEGMENT || eid == ATTACHMENTS {
            continue; // 进去继续找
        }
        if eid == ATTACHED_FILE {
            let end = body.saturating_add(esize).min(size);
            let mut name = String::new();
            let mut data: Vec<u8> = Vec::new();
            while f.stream_position().ok()? < end {
                let (cid, m1) = ebml_vint(&mut f, true)?;
                if m1 == 0 {
                    break;
                }
                let (csize, _m2) = ebml_vint(&mut f, false)?;
                if cid == FILE_NAME {
                    let mut buf = vec![0u8; csize.min(4096) as usize];
                    f.read_exact(&mut buf).ok()?;
                    name = String::from_utf8_lossy(&buf).to_string();
                } else if cid == FILE_DATA {
                    if csize <= 8 * 1024 * 1024 {
                        let mut buf = vec![0u8; csize as usize];
                        f.read_exact(&mut buf).ok()?;
                        data = buf;
                    } else {
                        f.seek(SeekFrom::Current(csize as i64)).ok()?;
                    }
                } else {
                    f.seek(SeekFrom::Current(csize as i64)).ok()?;
                }
            }
            if !data.is_empty() && !is_image(&data).is_empty() {
                return Some(data);
            }
            let low = name.to_lowercase();
            if (low.ends_with(".jpg") || low.ends_with(".jpeg") || low.ends_with(".png"))
                && !data.is_empty()
            {
                return Some(data);
            }
            continue;
        }
        // 其它元素整段跳过；size=0 或没有前进就退出，避免死循环
        let next = body.saturating_add(esize);
        if esize == 0 || next <= start {
            break;
        }
        f.seek(SeekFrom::Start(next.min(size))).ok()?;
    }
    None
}

/// mp4/mov 的 `moov.udta.meta.ilst.covr`。
pub fn mp4_cover(path: &Path) -> Option<Vec<u8>> {
    // ⚠ 只扫首尾各 8MB：`covr` 在 moov 里，moov 要么在头部（faststart）要么在尾部。
    // 以前是从头按 4MB 步进扫到文件尾 —— 一集 400MB 就要把 400MB 全读一遍，
    // 库在机械盘上时等于把游戏读条拖死。
    const WINDOW: u64 = 8 * 1024 * 1024;
    let mut f = std::fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let marks: Vec<u64> = if size <= WINDOW * 2 {
        vec![0]
    } else {
        vec![0, size - WINDOW]
    };
    for start in marks {
        f.seek(SeekFrom::Start(start)).ok()?;
        let mut buf = vec![0u8; WINDOW as usize];
        let got = f.read(&mut buf).ok()?;
        buf.truncate(got);
        let Some(i) = find(&buf, b"covr") else {
            continue;
        };
        let at = start + i as u64 + 4;
        f.seek(SeekFrom::Start(at)).ok()?;
        let mut hdr = [0u8; 16];
        f.read_exact(&mut hdr).ok()?;
        if &hdr[4..8] == b"data" {
            let dsize = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]) as u64;
            if dsize > 8 && dsize <= 8 * 1024 * 1024 {
                let mut out = vec![0u8; (dsize - 8) as usize];
                f.read_exact(&mut out).ok()?;
                if !is_image(&out).is_empty() {
                    return Some(out);
                }
            }
        }
    }
    None
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// 视频文件 → 封面字节（同目录优先，其次内嵌）。没有就 `None`。
pub fn cover_bytes(video: &Path) -> Option<(Vec<u8>, &'static str)> {
    sidecar_cover(video).or_else(|| embedded_cover(video))
}

/// 只取**同目录的封面图**（`cover.jpg` / 与视频同名图），不含内嵌。
///
/// 单集封面用它：和这集同名的图就是这集的图。
pub fn sidecar_cover(video: &Path) -> Option<(Vec<u8>, &'static str)> {
    if !video.is_file() {
        return None;
    }
    let blob = try_sidecar(video)?;
    let mime = is_image(&blob);
    if mime.is_empty() {
        return None;
    }
    Some((blob, mime))
}

/// 只取**目录级封面**（`cover.jpg` / `poster.jpg` 这类通用名，不含 `ep01.jpg`）。
///
/// 系列封面用它：整个番剧目录里那张通用名图是"整部门面"；
/// `ep01.jpg` 是某一集，拿来当整部封面会像随手截的一帧。
pub fn folder_cover(video: &Path) -> Option<(Vec<u8>, &'static str)> {
    let dir = video.parent()?;
    for name in COVER_FILES {
        let p = dir.join(name);
        if let Ok(blob) = std::fs::read(&p) {
            let mime = is_image(&blob);
            if !mime.is_empty() {
                return Some((blob, mime));
            }
        }
    }
    None
}

/// 只取**视频内嵌的封面**（mkv 附件 / mp4 `covr`），不含同目录图。
///
/// 注意：很多 WEB-DL 的 `covr` 是 16:9，拿来当整部封面会像"随便截的一帧"，
/// 所以系列封面只把它排在最后（离线兜底）。
pub fn embedded_cover(video: &Path) -> Option<(Vec<u8>, &'static str)> {
    if !video.is_file() {
        return None;
    }
    let ext = video
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    let blob = match ext.as_str() {
        ".mkv" | ".webm" | ".mka" => mkv_cover(video),
        ".mp4" | ".m4v" | ".mov" => mp4_cover(video),
        _ => None,
    }?;
    let mime = is_image(&blob);
    if mime.is_empty() {
        return None;
    }
    Some((blob, mime))
}

/// 超过宽度就按宽等比压成高质量 JPEG；已经够小就原样返回（避免二次有损）。
///
/// 透明 PNG 铺白底 —— 直接丢 alpha 会变成黑块。
pub fn fit_width_jpeg(blob: &[u8], width: u32, quality: u8) -> Option<Vec<u8>> {
    let img = image::load_from_memory(blob).ok()?;
    if img.width() <= width {
        return Some(blob.to_vec());
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut rgb = image::RgbImage::new(w, h);
    for (x, y, p) in rgba.enumerate_pixels() {
        let a = p[3] as u32;
        let mix = |c: u8| ((c as u32 * a + 255 * (255 - a)) / 255) as u8;
        rgb.put_pixel(x, y, image::Rgb([mix(p[0]), mix(p[1]), mix(p[2])]));
    }
    let new_h = ((h as f64 * width as f64 / w as f64).round() as u32).max(1);
    let out = image::imageops::resize(
        &rgb,
        width,
        new_h,
        image::imageops::FilterType::Lanczos3,
    );
    let mut buf: Vec<u8> = Vec::new();
    let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    image::DynamicImage::ImageRgb8(out)
        .write_with_encoder(enc)
        .ok()?;
    if buf.is_empty() {
        None
    } else {
        Some(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32) -> Vec<u8> {
        // 用"噪点"画，别让 PNG 压到 512 字节以下（`is_image` 的最小长度门槛）
        let img = image::RgbaImage::from_fn(w, h, |x, y| {
            image::Rgba([
                ((x * 7 + y * 13) % 256) as u8,
                ((x * 31 + y * 17) % 256) as u8,
                ((x * 67 + y * 29) % 256) as u8,
                255,
            ])
        });
        let mut buf = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .unwrap();
        buf
    }

    #[test]
    fn image_magic_is_strict() {
        assert_eq!(is_image(&[0xff, 0xd8, 0xff, 0, 0]), "");
        assert_eq!(is_image(&png(32, 32)), "image/png");
        // 小于 512 字节一律不认（防坏块被当封面）
        assert_eq!(is_image(b"\x89PNG\r\n\x1a\n"), "");
    }

    #[test]
    fn cache_key_matches_baseline() {
        // 固定期望值：blake2b(b"F:/x/a.mp4|1700000000", digest_size=8)
        assert_eq!(cache_key("F:/x/a.mp4|1700000000"), "4d9a572f24c35eb5");
    }

    #[test]
    fn sidecar_and_same_stem_are_preferred() {
        let dir = std::env::temp_dir().join(format!("mh-cov-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("ep01.mp4");
        std::fs::write(&video, b"not a real video").unwrap();
        // 先放 cover.jpg（同目录通用名）
        std::fs::write(dir.join("cover.jpg"), {
            let mut v = vec![0xff, 0xd8, 0xff];
            v.extend(vec![0u8; 600]);
            v
        })
        .unwrap();
        let got = cover_bytes(&video).expect("同目录 cover.jpg 应当命中");
        assert_eq!(got.1, "image/jpeg");
        // 与视频同名的图优先于通用名
        std::fs::write(dir.join("ep01.png"), png(32, 32)).unwrap();
        let got = cover_bytes(&video).expect("同名图应当优先");
        assert_eq!(got.1, "image/png");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 系列封面只认目录级图：`ep01.jpg` 是某一集，不能当整部门面。
    #[test]
    fn folder_cover_ignores_episode_stem() {
        let dir = std::env::temp_dir().join(format!("mh-folder-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("ep01.mp4");
        std::fs::write(&video, b"not a real video").unwrap();
        // 只有同集图：系列封面必须拒绝（它不是门面）
        std::fs::write(dir.join("ep01.png"), png(32, 32)).unwrap();
        assert!(folder_cover(&video).is_none(), "ep01.png 不是目录封面");
        assert!(sidecar_cover(&video).is_some(), "单集封面仍应命中同名图");
        // 放一张 poster.jpg：这才是门面
        std::fs::write(dir.join("poster.png"), png(48, 64)).unwrap();
        let got = folder_cover(&video).expect("poster.png 应当命中");
        assert_eq!(got.1, "image/png");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mp4_covr_box_is_extracted() {
        let dir = std::env::temp_dir().join(format!("mh-covmp4-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.mp4");
        let img = png(32, 32);
        let mut body = Vec::new();
        // 前面垫一段非 covr 数据，逼近真实布局
        body.extend(vec![0u8; 4096]);
        body.extend_from_slice(b"covr");
        body.extend_from_slice(&[0, 0, 0, 0]); // 占位 size
        body.extend_from_slice(b"data");
        body.extend_from_slice(&((img.len() + 8) as u32).to_be_bytes());
        body.extend_from_slice(&[0u8; 4]); // version/flags
        body.extend_from_slice(&img);
        std::fs::write(&p, &body).unwrap();
        let got = mp4_cover(&p).expect("covr 应当能抠出来");
        assert_eq!(is_image(&got), "image/png");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 8 字节 EBML size（首字节 0x01 + 7 字节大端）
    fn vint8(v: u64) -> Vec<u8> {
        let mut out = vec![0x01];
        out.extend_from_slice(&v.to_be_bytes()[1..]);
        out
    }

    fn elem(id: &[u8], body: &[u8]) -> Vec<u8> {
        let mut out = id.to_vec();
        out.extend(vint8(body.len() as u64));
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn mkv_attachment_cover_is_extracted() {
        let dir = std::env::temp_dir().join(format!("mh-covmkv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.mkv");
        let img = png(48, 48);
        let name = elem(b"\x46\x6E", b"cover.png");
        let data = elem(b"\x46\x5C", &img);
        let mut af = Vec::new();
        af.extend(name);
        af.extend(data);
        let attachments = elem(b"\x19\x41\xA4\x69", &elem(b"\x61\xA7", &af));
        let segment = elem(b"\x18\x53\x80\x67", &attachments);
        let mut file = vec![0x1A, 0x45, 0xDF, 0xA3];
        file.extend(segment);
        std::fs::write(&p, &file).unwrap();
        let got = mkv_cover(&p).expect("附件里的图应当能抠出来");
        assert_eq!(is_image(&got), "image/png");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fit_keeps_small_and_shrinks_wide() {
        let small = png(100, 50);
        assert_eq!(fit_width_jpeg(&small, 480, 90).unwrap(), small);
        let big = png(800, 400);
        let got = fit_width_jpeg(&big, 200, 90).unwrap();
        let img = image::load_from_memory(&got).unwrap();
        assert_eq!((img.width(), img.height()), (200, 100));
    }
}
