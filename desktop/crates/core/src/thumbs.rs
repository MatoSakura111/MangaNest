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
/// 压缩质量（82 → 86：配合 Lanczos3 减少小字/线条的块效应）。
pub const THUMB_QUALITY: u8 = 86;
/// 缩略图缓存键版本前缀；缩放算法/尺寸语义变更时递增，旧文件留在原地靠新键自然失效。
const CACHE_KEY_VERSION: &str = "v2";
/// 内存热点封面缓存上限（条数 / 约 16 MiB），命中零磁盘 IO。
const MEM_CACHE_MAX_ITEMS: usize = 512;
const MEM_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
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
}

/// 缓存键：`sha1("{version}|{src}|{stamp}|{size}")` 前 24 个 hex。
pub fn cache_key(src: &str, stamp: &str, size: u32) -> String {
    let raw = format!("{CACHE_KEY_VERSION}|{src}|{stamp}|{size}");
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
        if let Some(hit) = self.get_cached(key) {
            return (hit, true);
        }

        let p = self.path_of(key);
        match thumb_bytes(original, size, quality) {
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
            }
        }
    }
}

/// 原图字节 → 缩略图字节（JPEG，质量 82）。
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

pub fn thumb_bytes(data: &[u8], size: u32, quality: u8) -> Option<Vec<u8>> {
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
    let (tw, th) = target_size(img.width(), img.height(), size);
    // 先平铺白底转 RGB，再做 Lanczos3 高质量缩放（替代快速整数抽样，避免糊/锯齿）。
    let rgb = to_rgb8_white(&img);
    let thumb = if tw != rgb.width() || th != rgb.height() {
        image::imageops::resize(&rgb, tw, th, image::imageops::FilterType::Lanczos3)
    } else {
        rgb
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
        assert!(format!("{CACHE_KEY_VERSION}|{legacy_raw}").starts_with("v2|"));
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
