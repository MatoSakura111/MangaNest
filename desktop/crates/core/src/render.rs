//! 图片头解析与尺寸缓存（C11 / K13 契约）。
//!
//! **核心一条**：解析"被截断的图"不能用 `Image::open` / Pillow。
//! 云端取尺寸时只 Range 前 64 KB，Pillow 会抛 `image file is truncated`，
//! 一张都读不出来。所以这里直接按格式解析头部：
//! JPEG 扫 SOF、PNG 读 IHDR、GIF 读逻辑屏幕、WebP 读 VP8X/VP8/VP8L。
//!
//! 为什么这条重要：尺寸是"宽页独占一屏"的前提。前端等图片 `load` 完再记尺寸
//! → 翻到宽页才重排 → 用户看到"先小后大、突然缩放"。

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

/// 尺寸。与现版一致：认不出回 `None`，不编 0。
pub type Size = (u32, u32);

/// **只从头部字节**读宽高（不完整的数据也能读）。
///
/// 支持 JPEG（SOF0~SOF15）、PNG（IHDR）、GIF、WebP（VP8X / VP8 / VP8L）。
pub fn image_head_size(data: &[u8]) -> Option<Size> {
    if data.is_empty() {
        return None;
    }
    let n = data.len();

    // PNG：IHDR 在固定偏移
    if n >= 24 && &data[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
        let h = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
        return Some((w, h));
    }

    // GIF：逻辑屏幕宽高，小端
    if n >= 10 && (&data[0..6] == b"GIF87a" || &data[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([data[6], data[7]]) as u32;
        let h = u16::from_le_bytes([data[8], data[9]]) as u32;
        return Some((w, h));
    }

    // WebP
    if n >= 30 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return webp_size(data);
    }

    // JPEG：扫段找 SOF
    if n >= 2 && data[0] == 0xFF && data[1] == 0xD8 {
        return jpeg_size(data);
    }
    None
}

fn webp_size(data: &[u8]) -> Option<Size> {
    let n = data.len();
    let fourcc = &data[12..16];
    match fourcc {
        b"VP8X" if n >= 30 => {
            let w = 1 + (data[24] as u32 | (data[25] as u32) << 8 | (data[26] as u32) << 16);
            let h = 1 + (data[27] as u32 | (data[28] as u32) << 8 | (data[29] as u32) << 16);
            Some((w, h))
        }
        b"VP8 " if n >= 30 => {
            let w = u16::from_le_bytes([data[26], data[27]]) as u32 & 0x3FFF;
            let h = u16::from_le_bytes([data[28], data[29]]) as u32 & 0x3FFF;
            if w > 0 && h > 0 {
                Some((w, h))
            } else {
                None
            }
        }
        b"VP8L" if n >= 25 => {
            let b = &data[21..25];
            let w = 1 + ((((b[1] & 0x3F) as u32) << 8) | b[0] as u32);
            let h = 1
                + (((b[3] & 0x0F) as u32) << 10
                    | ((b[2] as u32) << 2)
                    | (((b[1] & 0xC0) as u32) >> 6));
            Some((w, h))
        }
        _ => None,
    }
}

fn jpeg_size(data: &[u8]) -> Option<Size> {
    let n = data.len();
    let mut i = 2usize;
    while i + 9 < n {
        if data[i] != 0xFF {
            i += 1;
            continue;
        }
        let m = data[i + 1];
        if m == 0xFF {
            i += 1;
            continue;
        }
        // 无长度的标记
        if m == 0xD8 || m == 0x01 || (0xD0..=0xD7).contains(&m) {
            i += 2;
            continue;
        }
        if i + 4 > n {
            return None;
        }
        let seg = ((data[i + 2] as usize) << 8) | data[i + 3] as usize;
        // SOF0~SOF15，排除 DHT(C4) / JPG(C8) / DAC(CC)
        if (0xC0..=0xCF).contains(&m) && !matches!(m, 0xC4 | 0xC8 | 0xCC) {
            if i + 9 > n {
                return None;
            }
            let h = ((data[i + 5] as u32) << 8) | data[i + 6] as u32;
            let w = ((data[i + 7] as u32) << 8) | data[i + 8] as u32;
            return if w > 0 && h > 0 { Some((w, h)) } else { None };
        }
        if seg == 0 {
            return None;
        }
        i += 2 + seg;
    }
    None
}

/// 阅读页长边上限。与现版 `render.READ_MAX` 一致。
///
/// 为什么必须有：库里真有 4480×3360 的 RGBA PNG（7.9 MB/张），解码成位图要 104 MB，
/// 翻一页等于让浏览器现解一亿像素。而上传时已经把云端那份压到 1/4.7，
/// 本机阅读读的偏偏是最重的那份。
pub const READ_MAX: u32 = 2600;
/// 阅读页重压质量。与现版 `to_jpeg(..., 86)` 一致。
pub const READ_QUALITY: u8 = 86;

/// 读一页交给阅读器：**小图原样给**（零开销），超过上限才缩一版。
///
/// 缩不成就原图直出 —— 顶多慢，不能白屏（现版同样的取舍）。
pub fn page_bytes(path: &Path, max: u32) -> Option<Vec<u8>> {
    // 先只读尺寸（不解码整图）
    let dim = image::ImageReader::open(path)
        .ok()?
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()?;
    if dim.0.max(dim.1) <= max {
        return std::fs::read(path).ok();
    }
    let raw = std::fs::read(path).ok()?;
    downscale_to_jpeg(&raw, max, READ_QUALITY).or(Some(raw))
}

/// 任意图片字节 → 长边不超过 `max` 的 JPEG。
pub fn downscale_to_jpeg(data: &[u8], max: u32, quality: u8) -> Option<Vec<u8>> {
    let img = image::load_from_memory(data).ok()?;
    let (w, h) = (img.width(), img.height());
    let out = if w.max(h) > max {
        // 用 Triangle：比 Lanczos3 快约 3 倍，4000→2600 的观感差别在阅读距离下看不出来
        img.resize(max, max, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    let rgb = crate::thumbs::to_rgb8_white(&out);
    let mut buf: Vec<u8> = Vec::new();
    let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    image::DynamicImage::ImageRgb8(rgb)
        .write_with_encoder(enc)
        .ok()?;
    if buf.is_empty() { None } else { Some(buf) }
}

/// 只读文件头这么多字节就够解析尺寸（截断的 JPEG 也能读）。
pub const HEAD_BYTES: usize = 64 * 1024;

/// 读文件头拿尺寸，按 `(路径, mtime, 大小)` 缓存。
///
/// 现版注释：一张 ~0.5ms。不缓存的话翻一本 200 页的书要读 200 次文件。
pub fn image_size(path: &Path) -> Option<Size> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let key = (path.to_string_lossy().to_string(), mtime, meta.len());

    if let Some(hit) = cache().lock().ok().and_then(|mut g| g.get(&key)) {
        return hit;
    }

    let got = read_head(path).and_then(|b| image_head_size(&b));
    if let Ok(mut g) = cache().lock() {
        g.insert(key, got);
    }
    got
}

fn read_head(path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).ok()?;
    let mut buf = vec![0u8; HEAD_BYTES];
    let mut read = 0usize;
    loop {
        match f.read(&mut buf[read..]) {
            Ok(0) => break,
            Ok(k) => {
                read += k;
                if read == buf.len() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    buf.truncate(read);
    Some(buf)
}

type SizeKey = (String, u64, u64);

/// 有界 LRU 缓存：满容量时只淘汰最久未访问的一项，不清空整表（避免下一轮全量重解码）。
struct SizeCache {
    map: HashMap<SizeKey, Option<Size>>,
    order: VecDeque<SizeKey>,
    max_items: usize,
}

impl SizeCache {
    fn new(max_items: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            max_items,
        }
    }

    fn promote(&mut self, key: &SizeKey) {
        if self.order.back() == Some(key) {
            return;
        }
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            if let Some(k) = self.order.remove(pos) {
                self.order.push_back(k);
            }
        }
    }

    fn get(&mut self, key: &SizeKey) -> Option<Option<Size>> {
        let val = *self.map.get(key)?;
        self.promote(key);
        Some(val)
    }

    fn insert(&mut self, key: SizeKey, val: Option<Size>) {
        if self.map.contains_key(&key) {
            self.map.insert(key.clone(), val);
            self.promote(&key);
            return;
        }
        while self.map.len() >= self.max_items {
            let Some(old) = self.order.pop_front() else {
                break;
            };
            self.map.remove(&old);
        }
        self.order.push_back(key.clone());
        self.map.insert(key, val);
    }
}

const IMAGE_SIZE_CACHE_MAX: usize = 4000;

fn cache() -> &'static Mutex<SizeCache> {
    static C: OnceLock<Mutex<SizeCache>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(SizeCache::new(IMAGE_SIZE_CACHE_MAX)))
}

/// 上传用的长边上限与质量（与现版 `render.to_jpeg` 默认值一致）。
pub const UP_MAX: u32 = 2560;
pub const UP_QUALITY: u8 = 92;
/// `sendPhoto` 的官方上限 10MB；留一点余量。
const UP_LIMIT: usize = 9 * 1024 * 1024;

/// 任意图片字节 → `sendPhoto` 能收的 JPEG。
///
/// **已经是 JPEG 且尺寸没超的直接原样返回**：重压一次只会掉画质。
/// 库里大半是 webp/gif，`sendPhoto` 只稳定认 JPEG/PNG，所以必须转。
/// 完整解码校验（在线下载拦假图用）：只验能不能解，不重新编码。
pub fn decode_ok(data: &[u8]) -> bool {
    decode_dims(data).is_some()
}

/// 解码取宽高（在线下载拦 1×1 信标与假图）。
pub fn decode_dims(data: &[u8]) -> Option<(u32, u32)> {
    if data.is_empty() {
        return None;
    }
    let img = image::load_from_memory(data).ok()?;
    Some((img.width(), img.height()))
}

/// 非 JPEG/PNG 的图（webp/gif/avif/bmp）统一转高质量 JPEG（不缩放）。
pub fn reencode_jpeg(data: &[u8], quality: u8) -> Option<Vec<u8>> {
    let img = image::load_from_memory(data).ok()?;
    let rgb = image::DynamicImage::ImageRgb8(img.to_rgb8());
    let mut buf = Vec::new();
    let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    rgb.write_with_encoder(enc).ok()?;
    Some(buf)
}

pub fn to_jpeg(data: &[u8], max_side: u32, quality: u8) -> Option<Vec<u8>> {
    if data.is_empty() {
        return None;
    }
    if data.starts_with(&[0xff, 0xd8, 0xff]) {
        if data.len() <= UP_LIMIT {
            // 解析不出尺寸也原样发（现版在 PIL 打不开时也是这个取舍：能发就发）
            let small = image_head_size(data)
                .map(|(w, h)| w.max(h) <= max_side)
                .unwrap_or(true);
            if small {
                return Some(data.to_vec());
            }
        }
    }
    downscale_to_jpeg(data, max_side, quality)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一个最小的 3×2 PNG（只到 IHDR 就够，后面不需要）
    fn png_3x2() -> Vec<u8> {
        let mut v = b"\x89PNG\r\n\x1a\n".to_vec();
        v.extend_from_slice(&[0, 0, 0, 13]); // IHDR 长度
        v.extend_from_slice(b"IHDR");
        v.extend_from_slice(&3u32.to_be_bytes());
        v.extend_from_slice(&2u32.to_be_bytes());
        v.extend_from_slice(&[8, 2, 0, 0, 0]); // bit depth 等
        v
    }

    fn gif_7x5() -> Vec<u8> {
        let mut v = b"GIF89a".to_vec();
        v.extend_from_slice(&7u16.to_le_bytes());
        v.extend_from_slice(&5u16.to_le_bytes());
        v.extend_from_slice(&[0; 8]);
        v
    }

    /// 构造一个含 SOF0 的最小 JPEG 头（APP0 段 + SOF0）
    fn jpeg_40x30() -> Vec<u8> {
        let mut v = vec![0xFF, 0xD8];
        // APP0 段：长度 16（2 字节长度 + 14 数据）
        v.extend_from_slice(&[0xFF, 0xE0, 0x00, 0x10]);
        v.extend_from_slice(b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
        // SOF0：长度 17，精度 8，高 30，宽 40
        v.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08]);
        v.extend_from_slice(&30u16.to_be_bytes());
        v.extend_from_slice(&40u16.to_be_bytes());
        v.extend_from_slice(&[0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
        v
    }

    #[test]
    fn reads_png() {
        assert_eq!(image_head_size(&png_3x2()), Some((3, 2)));
    }

    #[test]
    fn reads_gif() {
        assert_eq!(image_head_size(&gif_7x5()), Some((7, 5)));
    }

    #[test]
    fn reads_jpeg_sof() {
        assert_eq!(image_head_size(&jpeg_40x30()), Some((40, 30)));
    }

    #[test]
    fn truncated_jpeg_still_reads() {
        // C11：只给前 64 KB（这里更狠，只给到 SOF 结束）也必须读出来
        let full = jpeg_40x30();
        let cut = &full[..full.len() - 2];
        assert_eq!(image_head_size(cut), Some((40, 30)));
    }

    #[test]
    fn unknown_returns_none() {
        assert_eq!(image_head_size(b""), None);
        assert_eq!(image_head_size(b"not an image at all"), None);
        assert_eq!(image_head_size(&[0xFF, 0xD8, 0x00, 0x00]), None);
    }

    #[test]
    fn reads_webp_vp8x() {
        let mut v = b"RIFF".to_vec();
        v.extend_from_slice(&0u32.to_le_bytes());
        v.extend_from_slice(b"WEBP");
        v.extend_from_slice(b"VP8X");
        v.extend_from_slice(&10u32.to_le_bytes()); // chunk size
        v.extend_from_slice(&[0, 0, 0, 0]); // flags + reserved
        // 24-bit 小端，存的是 (值-1)
        v.extend_from_slice(&[99, 0, 0]); // w=100
        v.extend_from_slice(&[49, 0, 0]); // h=50
        assert_eq!(image_head_size(&v), Some((100, 50)));
    }

    #[test]
    fn image_size_caches_by_mtime() {
        let dir = std::env::temp_dir().join(format!("mh-render-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let f = dir.join("a.png");
        std::fs::write(&f, png_3x2()).unwrap();
        assert_eq!(image_size(&f), Some((3, 2)));
        // 再读一次走缓存
        assert_eq!(image_size(&f), Some((3, 2)));
        assert_eq!(image_size(&dir.join("nope.png")), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn size_cache_evicts_oldest_only_not_full_clear() {
        let mut c = SizeCache::new(3);
        c.insert(("a".into(), 1, 1), Some((1, 1)));
        c.insert(("b".into(), 1, 1), Some((2, 2)));
        c.insert(("c".into(), 1, 1), Some((3, 3)));
        assert_eq!(c.get(&("a".into(), 1, 1)), Some(Some((1, 1))));
        c.insert(("d".into(), 1, 1), Some((4, 4)));
        assert_eq!(c.map.len(), 3, "超容量只淘汰部分，不清空整表");
        assert!(c.map.get(&("b".into(), 1, 1)).is_none(), "最旧未访问项被淘汰");
        assert!(c.get(&("a".into(), 1, 1)).is_some(), "热点项保留");
        assert!(c.get(&("c".into(), 1, 1)).is_some());
        assert!(c.get(&("d".into(), 1, 1)).is_some());
    }
}

#[cfg(test)]
mod up_tests {
    use super::*;

    #[test]
    fn jpeg_within_limits_is_passed_through_untouched() {
        // 一个能解析出 3×2 的最小 JPEG 头
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
        jpeg.extend_from_slice(b"JFIF\0");
        jpeg.extend_from_slice(&[0xff, 0xc0, 0x00, 0x11, 0x08]);
        jpeg.extend_from_slice(&2u16.to_be_bytes());
        jpeg.extend_from_slice(&3u16.to_be_bytes());
        jpeg.push(3);
        let got = to_jpeg(&jpeg, 2560, 92).expect("应当原样返回");
        assert_eq!(got, jpeg, "已经是小 JPEG 就别重压");
    }

    #[test]
    fn garbage_is_none_not_a_panic() {
        assert!(to_jpeg(b"not an image", 2560, 92).is_none());
        assert!(to_jpeg(b"", 2560, 92).is_none());
    }
}
