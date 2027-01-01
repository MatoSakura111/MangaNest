//! 封面缩略图：磁盘缓存 + 缩放。
//!
//! 与 `backend/thumbs.py` 对齐。三条要点：
//!
//! 1. **缓存键必须带 `stamp`（mtime+size）**：文件一换（重新下载/改名替换），
//!    键就变，不会回旧封面。
//! 2. **键里的 `src` 要用虚拟路径**（分话书是 `<zip>#<子目录>`）：
//!    拿 zip 路径当键的话，5 话只会有一张封面，后面几话全命中它。
//! 3. **压不成不是失败**：解不开的图原样回给前端（降级），不许 500。

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sha1::{Digest, Sha1};

/// 缩略图长边。与现版 `render.THUMB_SIZE` 一致。
pub const THUMB_SIZE: u32 = 420;
/// 压缩质量（82 → 86 → 84：配合 Lanczos3 并兼顾体积/内存）。
pub const THUMB_QUALITY: u8 = 84;
/// 缩略图缓存键版本前缀；缩放算法/尺寸语义变更时递增，旧文件留在原地靠新键自然失效。
const CACHE_KEY_VERSION: &str = "v3";
/// 内存热点封面缓存上限（条数 / 约 8 MiB），命中零磁盘 IO。
const MEM_CACHE_MAX_ITEMS: usize = 256;
const MEM_CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;
/// 单张解码尺寸与分配上限，防止畸形大图 OOM。
const MAX_DECODE_DIM: u32 = 16_384;
const MAX_DECODE_ALLOC_BYTES: u64 = 256 * 1024 * 1024;

/// 内存 LRU：内部以 `Arc<[u8]>` 共享字节，命中时提升至队尾。
struct MemThumbLru {
    map: HashMap<String, Arc<[u8]>>,
    order: VecDeque<String>,
    bytes: usize,
    max_items: usize,
    max_bytes: usize,
}

impl Default for MemThumbLru {
    fn default() -> Self {
        Self::with_limits(MEM_CACHE_MAX_ITEMS, MEM_CACHE_MAX_BYTES)
    }
}

impl MemThumbLru {
    fn with_limits(max_items: usize, max_bytes: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            bytes: 0,
            max_items,
            max_bytes,
        }
    }

    fn promote(&mut self, key: &str) {
        if self.order.back().map(String::as_str) == Some(key) {
            return;
        }
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            if let Some(k) = self.order.remove(pos) {
                self.order.push_back(k);
            }
        }
    }

    fn get(&mut self, key: &str) -> Option<Arc<[u8]>> {
        let val = self.map.get(key).cloned()?;
        self.promote(key);
        Some(val)
    }

    fn put(&mut self, key: String, val: Arc<[u8]>) {
        if val.is_empty() || val.len() > 512 * 1024 {
            return;
        }
        if let Some(old) = self.map.remove(&key) {
            self.bytes = self.bytes.saturating_sub(old.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.map.len() >= self.max_items || self.bytes + val.len() > self.max_bytes {
            let Some(k) = self.order.pop_front() else {
                break;
            };
            if let Some(old) = self.map.remove(&k) {
                self.bytes = self.bytes.saturating_sub(old.len());
            }
        }
        self.bytes += val.len();
        self.order.push_back(key.clone());
        self.map.insert(key, val);
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.bytes = 0;
    }

    /// 磁盘缓存被 GC 删掉后同步摘掉内存副本，避免仍从 LRU 返回已删文件。
    fn remove(&mut self, key: &str) {
        if let Some(old) = self.map.remove(key) {
            self.bytes = self.bytes.saturating_sub(old.len());
            if let Some(pos) = self.order.iter().position(|k| k == key) {
                self.order.remove(pos);
            }
        }
    }
}

/// 缓存键：`sha1("{version}|{fit}|{src}|{stamp}|{size}")` 前 24 个 hex。
pub fn cache_key(src: &str, stamp: &str, size: u32) -> String {
    cache_key_with_fit(src, stamp, size, false)
}

/// 同上，但区分 `fit=cover` 裁切与默认保持比例两种产出。
pub fn cache_key_with_fit(src: &str, stamp: &str, size: u32, cover: bool) -> String {
    let fit = if cover { "cover" } else { "fit" };
    let raw = format!("{CACHE_KEY_VERSION}|{fit}|{src}|{stamp}|{size}");
    let mut h = Sha1::new();
    h.update(raw.as_bytes());
    let d = h.finalize();
    let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
    hex[..24].to_string()
}

#[derive(Clone)]
pub struct ThumbCache {
    folder: PathBuf,
    mem: Arc<Mutex<MemThumbLru>>,
}

impl ThumbCache {
    pub fn new(folder: impl Into<PathBuf>) -> Self {
        let folder = folder.into();
        let _ = std::fs::create_dir_all(&folder);
        Self {
            folder,
            mem: Arc::new(Mutex::new(MemThumbLru::default())),
        }
    }

    fn path_of(&self, key: &str) -> PathBuf {
        self.folder.join(format!("{key}.jpg"))
    }

    /// 命中就回缓存；否则把 `original` 压成缩略图、落盘、再回。
    ///
    /// 压不成（解不开 / 尺寸为 0）→ 把原图原样返回（`hit=false`）。
    pub fn serve(&self, key: &str, original: &[u8]) -> (Vec<u8>, bool) {
        self.serve_with(key, original, THUMB_SIZE, THUMB_QUALITY)
    }

    /// 同上，但可指定长边与质量（阅读页降采样也复用这一套）。
    fn write_raw(&self, p: &Path, bytes: &[u8]) -> bool {
        if let Err(e) = crate::atomic::atomic_bytes(p, bytes) {
            tracing::warn!(path = %p.display(), error = %e, "缩略图写缓存失败（每次都要重压）");
            return false;
        }
        true
    }

    pub fn serve_with(
        &self,
        key: &str,
        original: &[u8],
        size: u32,
        quality: u8,
    ) -> (Vec<u8>, bool) {
        self.serve_with_fit(key, original, size, quality, false)
    }

    /// 同上，`cover=true` 时按 3:4 顶部对齐裁切后再缩放。
    pub fn serve_with_fit(
        &self,
        key: &str,
        original: &[u8],
        size: u32,
        quality: u8,
        cover: bool,
    ) -> (Vec<u8>, bool) {
        if let Some(hit) = self.get_cached(key) {
            return (hit, true);
        }

        let p = self.path_of(key);
        match thumb_bytes_with_fit(original, size, quality, cover) {
            Some(out) => {
                // 先写 tmp 再 rename：并发请求同一张时不会读到半截文件
                self.write_raw(&p, &out);
                if let Ok(mut g) = self.mem.lock() {
                    g.put(key.to_string(), Arc::from(out.as_slice()));
                }
                (out, false)
            }
            None => (original.to_vec(), false),
        }
    }

    /// 直接写入已编码好的 JPEG 字节（避免调用方二次编解码）。
    pub fn put_raw(&self, key: &str, bytes: &[u8]) -> bool {
        if bytes.is_empty() {
            return false;
        }
        if let Ok(mut g) = self.mem.lock() {
            g.put(key.to_string(), Arc::from(bytes));
        }
        self.write_raw(&self.path_of(key), bytes)
    }

    /// 只看缓存，不生产（先查内存 LRU，再查磁盘缓存）。
    pub fn get_cached(&self, key: &str) -> Option<Vec<u8>> {
        let hit = self.mem.lock().ok().and_then(|mut g| g.get(key));
        if let Some(hit) = hit {
            return Some(hit.to_vec());
        }
        let bytes = std::fs::read(self.path_of(key)).ok()?;
        if bytes.is_empty() {
            None
        } else {
            if let Ok(mut g) = self.mem.lock() {
                g.put(key.to_string(), Arc::from(bytes.as_slice()));
            }
            Some(bytes)
        }
    }

    pub fn clear(&self) -> std::io::Result<usize> {
        if let Ok(mut g) = self.mem.lock() {
            g.clear();
        }
        let mut n = 0;
        for e in std::fs::read_dir(&self.folder)?.flatten() {
            if std::fs::remove_file(e.path()).is_ok() {
                n += 1;
            }
        }
        Ok(n)
    }

    pub fn count(&self) -> usize {
        std::fs::read_dir(&self.folder)
            .map(|rd| rd.flatten().filter(|e| e.path().is_file()).count())
            .unwrap_or(0)
    }

    /// 缓存目录总量（字节）。给设置页"缓存"那一栏用。
    pub fn size(&self) -> u64 {
        std::fs::read_dir(&self.folder)
            .map(|rd| {
                rd.flatten()
                    .filter_map(|e| e.metadata().ok())
                    .filter(|m| m.is_file())
                    .map(|m| m.len())
                    .sum()
            })
            .unwrap_or(0)
    }

    /// 总量超上限就删最旧的。**不做太勤**：每写一张都全目录扫一遍会很慢。
    pub fn gc(&self, max_bytes: u64) {
        let mut rows: Vec<(std::time::SystemTime, u64, PathBuf)> = match std::fs::read_dir(&self.folder) {
            Ok(rd) => rd
                .flatten()
                .filter_map(|e| {
                    let md = e.metadata().ok()?;
                    if !md.is_file() {
                        return None;
                    }
                    Some((md.modified().ok()?, md.len(), e.path()))
                })
                .collect(),
            Err(_) => return,
        };
        let total: u64 = rows.iter().map(|(_, n, _)| *n).sum();
        if total <= max_bytes {
            return;
        }
        rows.sort_by_key(|(t, _, _)| *t);
        let mut now = total;
        for (_, n, p) in rows {
            if now <= max_bytes {
                break;
            }
            if std::fs::remove_file(&p).is_ok() {
                now -= n;
                // 文件已删：同步清理内存 LRU 中同 key 的副本（文件名即 `<key>.jpg`）。
                if let Some(key) = p.file_stem().and_then(|s| s.to_str()) {
                    if let Ok(mut g) = self.mem.lock() {
                        g.remove(key);
                    }
                }
            }
        }
    }
}

/// 原图字节 → 缩略图字节（JPEG，默认质量见 `THUMB_QUALITY`）。
///
/// ⚠ 现版输出的是 **webp**（`thumb_webp`）。这里先用 JPEG：`image` 的 webp
/// 编码器只支持无损（体积反而更大），有损 webp 要绑 libwebp（要编 C 代码）。
/// 420px 的封面 JPEG 约 40 KB vs webp 约 30 KB，62 本多 600 KB —— 可接受，
/// 且**前端只看能不能显示**，不看 content-type。
/// 将任意图像（含 RGBA/16-bit）平铺白底转为 8-bit RGB，确保 JPEG 编码器可接收。
pub fn to_rgb8_white(img: &image::DynamicImage) -> image::RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let src = rgba.as_raw();
    let mut dst = Vec::with_capacity((w as usize) * (h as usize) * 3);
    for px in src.chunks_exact(4) {
        let a = px[3] as u32;
        if a == 255 {
            dst.extend_from_slice(&px[..3]);
        } else if a == 0 {
            dst.extend_from_slice(&[255, 255, 255]);
        } else {
            let inv = 255 - a;
            dst.push(((px[0] as u32 * a + 255 * inv) / 255) as u8);
            dst.push(((px[1] as u32 * a + 255 * inv) / 255) as u8);
            dst.push(((px[2] as u32 * a + 255 * inv) / 255) as u8);
        }
    }
    image::RgbImage::from_raw(w, h, dst).unwrap_or_else(|| img.to_rgb8())
}

/// 按“显示宽度为 `size` 的 3:4 封面”计算目标尺寸（绝不放大原图）。
///
/// - 竖图/足够高（`ow/oh <= 3/4`）：宽 `min(ow, size)`，高按比例圆整；
///   600×900 请求 400 → 400×600。
/// - 较宽/横图（`ow/oh > 3/4`）：高 `min(oh, ceil(size*4/3))`，宽按比例圆整，
///   且输出宽上限 `size*3`（超宽图等比套帽）；16:9 请求 400 → 949×534。
pub fn target_size(ow: u32, oh: u32, size: u32) -> (u32, u32) {
    if ow == 0 || oh == 0 || size == 0 {
        return (ow, oh);
    }
    let (ow64, oh64, size64) = (u64::from(ow), u64::from(oh), u64::from(size));
    if ow64 * 4 <= oh64 * 3 {
        let tw = size64.min(ow64);
        let th = ((oh64 * tw + ow64 / 2) / ow64).max(1);
        (tw as u32, th as u32)
    } else {
        let max_h = (size64 * 4 + 2) / 3;
        let th0 = oh64.min(max_h);
        let tw0 = ((ow64 * th0 + oh64 / 2) / oh64).max(1);
        let max_w = size64 * 3;
        if tw0 > max_w {
            let th = ((oh64 * max_w + ow64 / 2) / ow64).max(1);
            (max_w as u32, th as u32)
        } else {
            (tw0 as u32, th0.max(1) as u32)
        }
    }
}

/// `fit=cover` 的裁切矩形（等价 object-fit:cover; object-position:top center）。
///
/// 返回 `(x, y, w, h)`：竖/方图保持全宽、从顶部裁高；横图保持全高、水平居中裁宽。
pub fn cover_crop_rect(ow: u32, oh: u32) -> (u32, u32, u32, u32) {
    if ow == 0 || oh == 0 {
        return (0, 0, ow, oh);
    }
    let (ow64, oh64) = (u64::from(ow), u64::from(oh));
    if ow64 * 4 <= oh64 * 3 {
        // round(ow * 4 / 3) = (8*ow + 3) / 6
        let crop_h = ((8 * ow64 + 3) / 6).min(oh64).max(1) as u32;
        (0, 0, ow, crop_h)
    } else {
        // round(oh * 3 / 4) = (3*oh + 2) / 4
        let crop_w = ((3 * oh64 + 2) / 4).min(ow64).max(1) as u32;
        ((ow - crop_w) / 2, 0, crop_w, oh)
    }
}

/// `fit=cover` 的目标尺寸：按 3:4 裁切后，目标宽 `min(crop_w, size)`，高按 4/3 圆整，不放大。
pub fn cover_target_size(ow: u32, oh: u32, size: u32) -> (u32, u32) {
    if ow == 0 || oh == 0 || size == 0 {
        return (ow, oh);
    }
    let (_, _, crop_w, _) = cover_crop_rect(ow, oh);
    let tw = crop_w.min(size).max(1);
    // round(tw * 4 / 3) = (8*tw + 3) / 6
    let th = (((8 * u64::from(tw) + 3) / 6).max(1)) as u32;
    (tw, th)
}

pub fn thumb_bytes(data: &[u8], size: u32, quality: u8) -> Option<Vec<u8>> {
    thumb_bytes_with_fit(data, size, quality, false)
}

/// 解码 → 白底 RGB → （可选 cover 裁切）→ Lanczos3 缩放 → JPEG。
pub fn thumb_bytes_with_fit(
    data: &[u8],
    size: u32,
    quality: u8,
    cover: bool,
) -> Option<Vec<u8>> {
    if data.is_empty() {
        return None;
    }
    // 限制解码宽高与内存分配，避免畸形图像炸弹导致 OOM。
    let mut reader = image::ImageReader::new(std::io::Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_DECODE_DIM);
    limits.max_image_height = Some(MAX_DECODE_DIM);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);
    reader.limits(limits);
    let img = reader.decode().ok()?;
    // 先平铺白底转 RGB，再做 Lanczos3 高质量缩放（替代快速整数抽样，避免糊/锯齿）。
    let rgb = to_rgb8_white(&img);
    let (ow, oh) = rgb.dimensions();
    let thumb = if cover {
        let (cx, cy, cw, ch) = cover_crop_rect(ow, oh);
        let cropped = image::imageops::crop_imm(&rgb, cx, cy, cw, ch).to_image();
        let (tw, th) = cover_target_size(ow, oh, size);
        if tw != cw || th != ch {
            image::imageops::resize(&cropped, tw, th, image::imageops::FilterType::Lanczos3)
        } else {
            cropped
        }
    } else {
        let (tw, th) = target_size(ow, oh, size);
        if tw != ow || th != oh {
            image::imageops::resize(&rgb, tw, th, image::imageops::FilterType::Lanczos3)
        } else {
            rgb
        }
    };
    let mut buf: Vec<u8> = Vec::new();
    let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    image::DynamicImage::ImageRgb8(thumb)
        .write_with_encoder(enc)
        .ok()?;
    if buf.is_empty() {
        None
    } else {
        Some(buf)
    }
}

/// 目录书 → 第一张图的路径。`start` 用于分话书（取这一话的首图）。
pub fn first_image_of_dir(dir: &Path) -> Option<PathBuf> {
    crate::media::list_images(dir).into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造一张纯色 PNG（可解码）
    fn png(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(w, h, image::Rgb([200, 30, 30]));
        let mut buf = Vec::new();
        let enc = image::codecs::png::PngEncoder::new(&mut buf);
        image::ImageEncoder::write_image(
            enc,
            img.as_raw(),
            w,
            h,
            image::ExtendedColorType::Rgb8,
        )
        .unwrap();
        buf
    }

    #[test]
    fn cache_key_is_stable_and_sensitive() {
        let a = cache_key("f:/lib/a", "100:200", 420);
        let b = cache_key("f:/lib/a", "100:200", 420);
        assert_eq!(a, b, "同样输入必须同键");
        assert_eq!(a.len(), 24);
        // 换了 mtime/size 就是另一张（否则换封面永远不更新）
        assert_ne!(a, cache_key("f:/lib/a", "100:201", 420));
        // 分话书靠虚拟路径区分（否则 5 话共用一张封面）
        assert_ne!(a, cache_key("f:/lib/a#第2话", "100:200", 420));
    }

    #[test]
    fn cache_key_version_invalidates_legacy_keys() {
        let legacy_raw = "f:/lib/a|100:200|420";
        let mut h = Sha1::new();
        h.update(legacy_raw.as_bytes());
        let d = h.finalize();
        let hex: String = d.iter().map(|b| format!("{b:02x}")).collect();
        let legacy = hex[..24].to_string();
        let now = cache_key("f:/lib/a", "100:200", 420);
        assert_eq!(now.len(), 24);
        assert_ne!(now, legacy, "带版本前缀的新键必须与旧缓存键不同");
        assert!(format!("{CACHE_KEY_VERSION}|{legacy_raw}").starts_with("v3|"));
        // v2 旧键（带 v2|fit 前缀）也不再命中
        let v2_raw = "v2|f:/lib/a|100:200|420";
        let mut h2 = Sha1::new();
        h2.update(v2_raw.as_bytes());
        let d2 = h2.finalize();
        let v2_hex: String = d2.iter().map(|b| format!("{b:02x}")).collect();
        assert_ne!(now, v2_hex[..24]);
    }

    #[test]
    fn cache_key_distinguishes_cover_and_fit() {
        let a = cache_key_with_fit("f:/lib/a", "100:200", 400, false);
        let b = cache_key_with_fit("f:/lib/a", "100:200", 400, true);
        let c = cache_key("f:/lib/a", "100:200", 400);
        assert_eq!(a, c, "默认路径等价 cache_key");
        assert_ne!(a, b, "fit=cover 必须与默认保持比例分键");
        assert_eq!(b.len(), 24);
    }

    #[test]
    fn cover_crop_and_target_match_contract() {
        // (ow, oh, size, crop_x, crop_y, crop_w, crop_h, tw, th, 说明)
        let cases = [
            (600, 900, 400, 0, 0, 600, 800, 400, 533, "竖图 400 宽出 400×533"),
            (1600, 900, 400, 462, 0, 675, 900, 400, 533, "横图居中裁 3:4 出 400×533"),
            (300, 400, 720, 0, 0, 300, 400, 300, 400, "不放大原图"),
            (100, 100, 400, 12, 0, 75, 100, 75, 100, "方图裁 3:4 不放大"),
            (1920, 1080, 720, 555, 0, 810, 1080, 720, 960, "16:9 请求 720"),
        ];
        for (ow, oh, size, cx, cy, cw, ch, tw, th, why) in cases {
            assert_eq!(cover_crop_rect(ow, oh), (cx, cy, cw, ch), "crop: {why}");
            assert_eq!(cover_target_size(ow, oh, size), (tw, th), "target: {why}");
        }
    }

    #[test]
    fn cover_thumb_bytes_exact_dimensions() {
        let portrait = png(600, 900);
        let out = thumb_bytes_with_fit(&portrait, 400, THUMB_QUALITY, true).unwrap();
        let img = image::load_from_memory(&out).unwrap();
        assert_eq!((img.width(), img.height()), (400, 533), "竖图 cover");
        assert!(out.starts_with(&[0xFF, 0xD8, 0xFF]));

        let landscape = png(1600, 900);
        let out = thumb_bytes_with_fit(&landscape, 400, THUMB_QUALITY, true).unwrap();
        let img = image::load_from_memory(&out).unwrap();
        assert_eq!((img.width(), img.height()), (400, 533), "横图 cover 不再 996×560");
    }

    #[test]
    fn cover_small_image_is_not_upscaled() {
        let src = png(100, 80);
        let out = thumb_bytes_with_fit(&src, 400, THUMB_QUALITY, true).unwrap();
        let img = image::load_from_memory(&out).unwrap();
        assert_eq!((img.width(), img.height()), (60, 80), "cover 小图按 3:4 裁切且不放大");
    }

    #[test]
    fn non_cover_behavior_unchanged() {
        let src = png(1600, 900);
        let out = thumb_bytes_with_fit(&src, 400, THUMB_QUALITY, false).unwrap();
        let img = image::load_from_memory(&out).unwrap();
        assert_eq!((img.width(), img.height()), target_size(1600, 900, 400));
        assert_eq!((img.width(), img.height()), (949, 534));
    }

    #[test]
    fn default_mem_lru_limits_are_8mib_and_256_items() {
        let lru = MemThumbLru::default();
        assert_eq!(lru.max_bytes, 8 * 1024 * 1024, "内存缓存上限 8 MiB");
        assert_eq!(lru.max_items, 256, "内存缓存条数上限 256");
        assert_eq!(MEM_CACHE_MAX_BYTES, 8 * 1024 * 1024);
        assert_eq!(MEM_CACHE_MAX_ITEMS, 256);
    }

    #[test]
    fn target_size_matches_cover_contract() {
        // (ow, oh, size, expect_w, expect_h, 说明)
        let cases = [
            (600, 900, 400, 400, 600, "竖版 2:3 按宽 400 出 400×600"),
            (600, 900, 720, 600, 900, "请求大于原图宽时不放大"),
            (1200, 800, 420, 840, 560, "横图 3:2 高度取 ceil(420*4/3)=560"),
            (1920, 1080, 400, 949, 534, "16:9 请求 400 约 949×534"),
            (4000, 1000, 400, 1200, 300, "超宽图宽度上限 size*3 且保比例"),
            (750, 1000, 400, 400, 533, "3:4 边界按竖图"),
            (751, 1000, 400, 401, 534, "略高于 3:4 边界按横图并受高度帽"),
            (100, 80, 420, 100, 80, "小图不放大"),
        ];
        for (ow, oh, size, ew, eh, why) in cases {
            assert_eq!(target_size(ow, oh, size), (ew, eh), "{why}: {ow}×{oh} size={size}");
        }
    }

    #[test]
    fn thumb_shrinks_and_keeps_aspect() {
        let src = png(1200, 800);
        let out = thumb_bytes(&src, 420, THUMB_QUALITY).expect("应当能压");
        assert!(!out.is_empty());
        // 横图按 3:4 封面高度需求缩放：840×560
        let img = image::load_from_memory(&out).unwrap();
        assert_eq!(img.width(), 840);
        assert_eq!(img.height(), 560, "等比缩放");
    }

    #[test]
    fn thumb_shrinks_portrait_to_requested_width() {
        let src = png(600, 900);
        let out = thumb_bytes(&src, 400, THUMB_QUALITY).expect("应当能压");
        let img = image::load_from_memory(&out).unwrap();
        assert_eq!((img.width(), img.height()), (400, 600), "竖版封面宽度必须等于请求宽");
    }

    #[test]
    fn small_image_is_not_upscaled() {
        let src = png(100, 80);
        let out = thumb_bytes(&src, 420, THUMB_QUALITY).unwrap();
        let img = image::load_from_memory(&out).unwrap();
        assert_eq!((img.width(), img.height()), (100, 80), "小图不该被放大");
    }

    #[test]
    fn undecodable_falls_back_to_original() {
        let junk = b"not an image".to_vec();
        assert!(thumb_bytes(&junk, 420, THUMB_QUALITY).is_none());
        let dir = std::env::temp_dir().join(format!("mh-thumbs-{}", std::process::id()));
        let c = ThumbCache::new(&dir);
        let (out, hit) = c.serve("k1", &junk);
        assert!(!hit);
        assert_eq!(out, junk, "压不成要原样回，不许 500");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn second_call_hits_disk_cache() {
        let dir = std::env::temp_dir().join(format!("mh-thumbs2-{}", std::process::id()));
        let c = ThumbCache::new(&dir);
        let src = png(900, 600);
        let (first, hit1) = c.serve("k2", &src);
        assert!(!hit1);
        let (second, hit2) = c.serve("k2", &src);
        assert!(hit2, "第二次应当命中缓存");
        assert_eq!(first, second);
        assert_eq!(c.count(), 1);
        assert!(c.size() > 0);
        let _ = fs_ok(&dir);
    }

    #[test]
    fn rgba_png_encodes_to_jpeg_and_caches() {
        let img = image::RgbaImage::from_pixel(64, 64, image::Rgba([20, 120, 220, 128]));
        let mut src = Vec::new();
        let enc = image::codecs::png::PngEncoder::new(&mut src);
        image::ImageEncoder::write_image(
            enc,
            img.as_raw(),
            64,
            64,
            image::ExtendedColorType::Rgba8,
        )
        .unwrap();

        let dir = std::env::temp_dir().join(format!("mh-thumbs-rgba-{}", std::process::id()));
        let c = ThumbCache::new(&dir);
        let (out, hit1) = c.serve("rgba_k", &src);
        assert!(!hit1);
        assert!(out.starts_with(&[0xFF, 0xD8, 0xFF]), "RGBA PNG 必须成功编码为 JPEG");
        assert!(c.get_cached("rgba_k").is_some(), "缓存必须落盘");
        let _ = fs_ok(&dir);
    }

    #[test]
    fn mem_lru_promotes_on_get_and_evicts_oldest() {
        let mut lru = MemThumbLru::with_limits(2, 1024);
        lru.put("a".into(), Arc::from([1u8; 4].as_slice()));
        lru.put("b".into(), Arc::from([2u8; 4].as_slice()));
        // 访问 a 使其升为 MRU，淘汰时应先踢掉最久未用的 b。
        assert_eq!(lru.get("a").as_deref(), Some(&[1u8; 4][..]));
        lru.put("c".into(), Arc::from([3u8; 4].as_slice()));
        assert!(lru.get("b").is_none());
        assert_eq!(lru.get("a").as_deref(), Some(&[1u8; 4][..]));
        assert_eq!(lru.get("c").as_deref(), Some(&[3u8; 4][..]));
    }

    #[test]
    fn mem_lru_reinsert_updates_bytes_and_order() {
        let mut lru = MemThumbLru::with_limits(2, 10);
        lru.put("a".into(), Arc::from([1u8; 4].as_slice()));
        lru.put("b".into(), Arc::from([2u8; 4].as_slice()));
        lru.put("a".into(), Arc::from([9u8; 5].as_slice()));
        assert_eq!(lru.bytes, 9);
        lru.put("c".into(), Arc::from([3u8; 4].as_slice()));
        assert!(lru.get("b").is_none());
        assert_eq!(lru.get("a").as_deref(), Some(&[9u8; 5][..]));
        assert_eq!(lru.bytes, 9);
    }

    #[test]
    fn mem_lru_over_capacity_evicts_only_oldest_keeps_hot() {
        let cases = [("a", "b"), ("b", "a"), ("c", "a")];
        for (hot, evicted) in cases {
            let mut lru = MemThumbLru::with_limits(3, 1024);
            for k in ["a", "b", "c"] {
                lru.put(k.into(), Arc::from([1u8; 4].as_slice()));
            }
            assert!(lru.get(hot).is_some());
            lru.put("d".into(), Arc::from([4u8; 4].as_slice()));
            assert_eq!(lru.map.len(), 3, "只淘汰部分");
            assert!(lru.get(evicted).is_none(), "最旧项淘汰: {evicted}");
            assert!(lru.get(hot).is_some(), "热点保留: {hot}");
            assert!(lru.get("d").is_some());
        }
    }

    #[test]
    fn gc_deletes_oldest_and_syncs_mem_lru() {
        let dir = std::env::temp_dir().join(format!("mh-thumbs-gc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let c = ThumbCache::new(&dir);
        let a = vec![1u8; 200];
        let b = vec![2u8; 200];
        assert!(c.put_raw("key_a", &a));
        assert!(c.put_raw("key_b", &b));
        assert_eq!(c.count(), 2);
        // 上限低于总量：必须删掉至少一个最旧文件，并同步摘掉内存副本。
        c.gc(250);
        assert_eq!(c.count(), 1, "GC 后总量应压到上限内");
        assert!(c.size() <= 250);
        {
            let g = c.mem.lock().unwrap();
            let alive = dir.join(format!("{}.jpg", if dir.join("key_a.jpg").exists() { "key_a" } else { "key_b" }));
            assert!(alive.exists());
            assert_eq!(g.map.len(), 1, "内存 LRU 只能保留未删文件的 key");
            let alive_key = alive.file_stem().unwrap().to_string_lossy().to_string();
            assert!(g.map.contains_key(&alive_key));
        }
        let removed_key = if dir.join("key_a.jpg").exists() { "key_b" } else { "key_a" };
        assert!(c.get_cached(removed_key).is_none(), "已删 key 不得再返回缓存");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decode_rejects_oversized_and_corrupt_inputs() {
        assert!(thumb_bytes(&[], 420, THUMB_QUALITY).is_none());
        assert!(thumb_bytes(b"\x89PNG\r\n\x1a\nbad", 420, THUMB_QUALITY).is_none());

        // 构造合法 PNG 签名 + 超限宽高 IHDR（16385x1），验证 Limits 拦截且不分配大图缓冲。
        let mut bomb = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        let mut ihdr = Vec::from(*b"IHDR");
        ihdr.extend_from_slice(&(MAX_DECODE_DIM + 1).to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        let crc = crc32_ieee(&ihdr);
        bomb.extend_from_slice(&13u32.to_be_bytes());
        bomb.extend_from_slice(&ihdr);
        bomb.extend_from_slice(&crc.to_be_bytes());
        assert!(thumb_bytes(&bomb, 420, THUMB_QUALITY).is_none());
    }

    fn crc32_ieee(bytes: &[u8]) -> u32 {
        let mut crc = !0u32;
        for &b in bytes {
            crc ^= u32::from(b);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xedb8_8320 & mask);
            }
        }
        !crc
    }

    fn fs_ok(p: &Path) -> std::io::Result<()> {
        let _ = std::fs::remove_dir_all(p);
        Ok(())
    }
}
