//! `GET /api/thumb/<id>` 与 `GET /api/thumbfile?path=` —— 封面。
//!
//! 与 `api_books.h_thumb / h_thumbfile` 对齐。三个细节：
//!
//! 1. **分话书（`<zip>#<子目录>`）要用真实文件 + 这一话的起始页**，
//!    缓存键用**虚拟路径** —— 否则 5 话共用一张封面，合集卡的幻灯片原地闪
//!    。
//! 2. **`stamp` 取 mtime+size**：文件换了键就变，不会回旧封面。
//! 3. **取不到首图回 404 + 一句人话**，不是空白图。

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use mh_core::media;
use mh_core::paths::norm_path;
use mh_core::thumbs::{cache_key_with_fit, THUMB_QUALITY, THUMB_SIZE};

use crate::state::AppState;

/// 一张图 + 它的 mime。
struct FirstImage {
    data: Vec<u8>,
    mime: &'static str,
    stamp: String,
}

/// 目录 / zip / pdf 的首图（`start` = 从第几张开始，分话书用）。
fn first_image_of(target: &Path, start: usize, pdf: &crate::pdf::PdfCache) -> Option<FirstImage> {
    if target.is_dir() {
        let imgs = media::list_images(target);
        let p = imgs.get(start).or_else(|| imgs.first())?;
        let data = std::fs::read(p).ok()?;
        let md = std::fs::metadata(p).ok()?;
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mime = media_mime(&data, p);
        return Some(FirstImage {
            data,
            mime,
            stamp: format!("{mtime}:{}", md.len()),
        });
    }

    // 归档：按后缀分流
    let kind = media::arch_kind(&target.to_string_lossy());
    if kind.is_empty() {
        // 单个图片文件（很少见，但 path 可能是图）
        let data = std::fs::read(target).ok()?;
        let md = std::fs::metadata(target).ok()?;
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        return Some(FirstImage {
            mime: media_mime(&data, target),
            data,
            stamp: format!("{mtime}:{}", md.len()),
        });
    }
    if kind == "pdf" {
        // 一页一张 JPEG 的 PDF：直接抽第一页当封面（Flate 包裹的也能解）
        let data = pdf.first(target)?;
        let md = std::fs::metadata(target).ok()?;
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        return Some(FirstImage {
            data,
            mime: "image/jpeg",
            stamp: format!("{mtime}:{}", md.len()),
        });
    }

    let entries = media::archive_entries(target);
    let name = entries.get(start).or_else(|| entries.first())?;
    let data = media::archive_read(target, name)?;
    let md = std::fs::metadata(target).ok()?;
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(FirstImage {
        mime: media_mime(&data, Path::new(name)),
        data,
        stamp: format!("{mtime}:{}", md.len()),
    })
}

/// 按魔数判 mime（**不看扩展名**：`.jpg` 的 webp 很常见）。
fn media_mime(data: &[u8], path: &Path) -> &'static str {
    if let Some(m) = crate::mime::sniff(data) {
        return m;
    }
    crate::mime::for_path(&path.to_string_lossy())
}

/// 允许请求的最大缩略图长边。`THUMB_SIZE`（420）仍是"没传 w"时的默认值；
/// 书架在 125%/150% 系统缩放或大屏上需要更清晰的图，这里把请求上限放宽到 720。
const THUMB_MAX_W: u32 = 720;

/// `?w=` 的解析：只认 48..=THUMB_MAX_W，别的值一律回长边默认值（THUMB_SIZE）。
///
/// 为什么需要它
/// 左栏那张卡只有 36×50 CSS（2 倍屏 = 72×100 物理像素），
/// 却拿 420px 的图去缩 —— 浏览器一步缩 5~6 倍，高频细节全糊。按实际显示
/// 尺寸出图（108 = 3 倍）几乎不用再缩，边缘就实了。
/// 缓存键 `cache_key(src, stamp, size)` 已含 size 与版本前缀，720/560 档不会串旧的 280/420 缓存。
fn size_param(q: &std::collections::HashMap<String, String>) -> u32 {
    q.get("w")
        .and_then(|w| w.trim().parse::<u32>().ok())
        .map(|w| w.clamp(48, THUMB_MAX_W))
        .unwrap_or(THUMB_SIZE)
}

/// `?fit=cover` 时走 3:4 顶部对齐裁切；缺省/其他值保持原比例行为。
fn fit_cover_param(q: &std::collections::HashMap<String, String>) -> bool {
    q.get("fit")
        .map(|v| v.trim().eq_ignore_ascii_case("cover"))
        .unwrap_or(false)
}

/// 生成并发闸门：限制同时解码/缩放的阻塞任务数，避免大图同时解码把内存顶爆。
static THUMB_GEN_SEM: LazyLock<tokio::sync::Semaphore> =
    LazyLock::new(|| tokio::sync::Semaphore::new(4));

/// 目录首图元数据缓存条目：命中时需同时校验目录 mtime 与首图精确 mtime/长度。
struct DirFirstEntry {
    dir_mtime: u64,
    path: PathBuf,
    file_mtime: u128,
    file_len: u64,
    stamp: String,
}

/// 目录首图元数据快缓存：`(dir_norm, start) -> DirFirstEntry`。
/// 命中缩略图缓存时彻底避免重扫目录与读取 5-10MB 原图。
const DIR_FIRST_CACHE_MAX: usize = 2048;

/// 目录首图元数据 LRU：满容量时只淘汰最久未访问项，不清空整表；手动 invalidate_all 仍全清。
struct DirFirstCache {
    map: HashMap<(String, usize), DirFirstEntry>,
    order: VecDeque<(String, usize)>,
    max_items: usize,
}

impl DirFirstCache {
    fn new(max_items: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            max_items,
        }
    }

    fn promote(&mut self, key: &(String, usize)) {
        if self.order.back() == Some(key) {
            return;
        }
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            if let Some(k) = self.order.remove(pos) {
                self.order.push_back(k);
            }
        }
    }

    fn get(&mut self, key: &(String, usize)) -> Option<&DirFirstEntry> {
        if !self.map.contains_key(key) {
            return None;
        }
        self.promote(key);
        self.map.get(key)
    }

    fn insert(&mut self, key: (String, usize), val: DirFirstEntry) {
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

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
    }

    fn len(&self) -> usize {
        self.map.len()
    }
}

static DIR_FIRST_CACHE: LazyLock<Mutex<DirFirstCache>> =
    LazyLock::new(|| Mutex::new(DirFirstCache::new(DIR_FIRST_CACHE_MAX)));

fn mtime_secs(md: &std::fs::Metadata) -> u64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn mtime_nanos(md: &std::fs::Metadata) -> u128 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// 清目录首图缓存（手动失效入口）：仍保持全清语义。
pub(crate) fn invalidate_all() {
    if let Ok(mut g) = DIR_FIRST_CACHE.lock() {
        g.clear();
    }
}

fn dir_first_meta(target: &Path, start: usize) -> Option<(PathBuf, String)> {
    let dir_mtime = std::fs::metadata(target).ok().map(|m| mtime_secs(&m)).unwrap_or(0);
    let ck = (norm_path(&target.to_string_lossy()), start);
    if let Ok(mut g) = DIR_FIRST_CACHE.lock() {
        if let Some(ent) = g.get(&ck) {
            if ent.dir_mtime == dir_mtime {
                if let Ok(md) = std::fs::metadata(&ent.path) {
                    if mtime_nanos(&md) == ent.file_mtime && md.len() == ent.file_len {
                        return Some((ent.path.clone(), ent.stamp.clone()));
                    }
                }
            }
        }
    }
    let imgs = media::list_images(target);
    let p = imgs.get(start).or_else(|| imgs.first())?.clone();
    let md = std::fs::metadata(&p).ok()?;
    let stamp = format!("{}:{}", mtime_nanos(&md), md.len());
    if let Ok(mut g) = DIR_FIRST_CACHE.lock() {
        g.insert(
            ck,
            DirFirstEntry {
                dir_mtime,
                path: p.clone(),
                file_mtime: mtime_nanos(&md),
                file_len: md.len(),
                stamp: stamp.clone(),
            },
        );
    }
    Some((p, stamp))
}

fn cached_jpeg_response(bytes: Vec<u8>) -> Response {
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache"),
    );
    resp
}

/// 统一出图：目录书与单文件均先查内存/磁盘缓存，未命中才读取并解码原图。
fn respond(
    state: &AppState,
    target: &Path,
    start: usize,
    key_src: &str,
    err: &str,
    size: u32,
    cover: bool,
) -> Response {
    let norm_src = norm_path(key_src);
    if target.is_dir() {
        if let Some((first_p, stamp)) = dir_first_meta(target, start) {
            let key = cache_key_with_fit(&norm_src, &stamp, size, cover);
            if let Some(cached) = state.thumbs.get_cached(&key) {
                return cached_jpeg_response(cached);
            }
            if let Ok(data) = std::fs::read(&first_p) {
                let mime = media_mime(&data, &first_p);
                let quality = if size <= 160 { 88 } else { THUMB_QUALITY };
                let (out, hit) = state.thumbs.serve_with_fit(&key, &data, size, quality, cover);
                let ctype = if hit || out != data { "image/jpeg" } else { mime };
                let mut resp = Response::new(Body::from(out));
                resp.headers_mut()
                    .insert(header::CONTENT_TYPE, HeaderValue::from_static(ctype));
                resp.headers_mut().insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("no-cache"),
                );
                return resp;
            }
        }
    } else if target.is_file() {
        if let Ok(md) = std::fs::metadata(target) {
            let stamp = format!("{}:{}", mtime_nanos(&md), md.len());
            let key = cache_key_with_fit(&norm_src, &stamp, size, cover);
            if let Some(cached) = state.thumbs.get_cached(&key) {
                return cached_jpeg_response(cached);
            }
        }
    }

    let Some(img) = first_image_of(target, start, &state.pdf) else {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(json!({"error": err})),
        )
            .into_response();
    };

    let key = cache_key_with_fit(&norm_src, &img.stamp, size, cover);
    // 小图给高一档质量：108px 的 JPEG 用 84 仍易起块，小图提到 88
    let quality = if size <= 160 { 88 } else { THUMB_QUALITY };
    let (out, hit) = state.thumbs.serve_with_fit(&key, &img.data, size, quality, cover);
    // 压不成时 out 就是原图 —— content-type 要跟着变（现版同样处理）
    let ctype = if hit || out != img.data {
        "image/jpeg"
    } else {
        img.mime
    };

    let mut resp = Response::new(Body::from(out));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(ctype));
    // 封面 URL 不含内容版本、内容却会随 mtime 变 → no-cache 让浏览器每次重验
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache"),
    );
    resp
}

/// `GET /api/thumb/<id>`
pub async fn get_thumb(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let size = size_param(&q);
    let cover = fit_cover_param(&q);
    let cfg = state.store.config_arc();
    let roots = mh_core::library::scan_roots(&cfg);
    if roots.is_empty() {
        return (StatusCode::NOT_FOUND, axum::Json(json!({"error": "还没设置漫画库目录"}))).into_response();
    }

    // 找书：逐个根扫（走缓存，通常毫秒级）
    let mut found: Option<(PathBuf, usize, String)> = None;
    for r in roots {
        let svc = state.library.clone();
        let p = PathBuf::from(&r);
        let Ok(snap) = tokio::task::spawn_blocking(move || svc.snapshot(&p, false)).await else {
            continue;
        };
        if let Some(b) = snap.find_by_id(&id) {
            // 分话书：path 是 `<zip>#<子目录>`，真实文件在 archiveSrc
            let target = if !b.archive_src.is_empty() {
                PathBuf::from(&b.archive_src)
            } else {
                PathBuf::from(&b.path)
            };
            let start = b.archive_range.first().copied().unwrap_or(0);
            found = Some((target, start, b.path.clone()));
            break;
        }
    }

    let Some((target, start, key_src)) = found else {
        return (StatusCode::NOT_FOUND, axum::Json(json!({"error": "找不到这本书"}))).into_response();
    };
    let st = Arc::clone(&state);
    let _permit = THUMB_GEN_SEM.acquire().await.ok();
    tokio::task::spawn_blocking(move || respond(&st, &target, start, &key_src, "这本书没有可用封面", size, cover))
        .await
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(json!({"error": "缩略图任务失败"}))).into_response())
}

/// `GET /api/thumbfile?path=`（归档书 / 分话书的虚拟路径都走这条）
pub async fn get_thumbfile(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let vpath = params.get("path").cloned().unwrap_or_default();
    if vpath.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, axum::Json(json!({"error": "缺 path 参数"}))).into_response();
    }
    if crate::webdav::is_webdav_path(&vpath) {
        let cfg = state.store.config();
        return match crate::webdav::fetch_bytes(&cfg, &vpath).await {
            Ok((data, ct)) => (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, HeaderValue::from_str(&ct).unwrap_or_else(|_| HeaderValue::from_static("image/jpeg"))),
                    (header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=1800")),
                ],
                Body::from(data),
            )
                .into_response(),
            Err(e) => (StatusCode::NOT_FOUND, axum::Json(json!({"error": e}))).into_response(),
        };
    }
    let size = size_param(&params);
    let cover = fit_cover_param(&params);

    let st = Arc::clone(&state);
    let _permit = THUMB_GEN_SEM.acquire().await.ok();
    tokio::task::spawn_blocking(move || {
        // 虚拟路径 `<zip>#<子目录>` → 先校验真实文件路径再解包
        let (target, start) = match vpath.split_once('#') {
            Some((file, sub)) => {
                let p = PathBuf::from(file);
                if !p.exists() {
                    return (StatusCode::NOT_FOUND, axum::Json(json!({"error": "文件不存在"}))).into_response();
                }
                if !allowed(&st, &p) {
                    return (StatusCode::FORBIDDEN, axum::Json(json!({"error": "路径不在允许的根目录内"}))).into_response();
                }
                let entries = media::archive_entries(&p);
                let (_, a, _b) = mh_core::library::split_parts(&entries)
                    .into_iter()
                    .find(|(n, _, _)| n == sub)
                    .unwrap_or_default();
                (p, a)
            }
            None => {
                let p = PathBuf::from(&vpath);
                if !p.exists() {
                    return (StatusCode::NOT_FOUND, axum::Json(json!({"error": "文件不存在"}))).into_response();
                }
                if !allowed(&st, &p) {
                    return (StatusCode::FORBIDDEN, axum::Json(json!({"error": "路径不在允许的根目录内"}))).into_response();
                }
                (p, 0)
            }
        };
        respond(&st, &target, start, &vpath, "取不到首图", size, cover)
    })
    .await
    .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(json!({"error": "缩略图任务失败"}))).into_response())
}

/// 路径守卫：必须在某个扫描根之下。
fn allowed(state: &AppState, p: &Path) -> bool {
    let cfg = state.store.config_arc();
    let roots = mh_core::library::scan_roots(&cfg);
    mh_core::paths::is_under_any_root(p, &roots)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_range_finds_volumes() {
        let entries: Vec<String> = vec![
            "书/001_第1話/000.jpg".into(),
            "书/001_第1話/001.jpg".into(),
            "书/002_第2話/000.jpg".into(),
        ];
        let v = mh_core::library::split_parts(&entries);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].0, "001_第1話");
        assert_eq!(v[0].1, 0);
        assert_eq!(v[1].0, "002_第2話");
        assert_eq!(v[1].1, 2, "第二话从第 2 张开始");
    }

    #[test]
    fn split_range_empty_for_flat_entries() {
        let e: Vec<String> = vec!["000.jpg".into(), "001.jpg".into()];
        assert!(mh_core::library::split_parts(&e).is_empty());
    }

    #[test]
    fn mime_prefers_magic_bytes() {
        assert_eq!(media_mime(b"\xFF\xD8\xFF\xE0xx", Path::new("a.png")), "image/jpeg");
        assert_eq!(media_mime(b"\x89PNG\r\n\x1A\nxx", Path::new("a.jpg")), "image/png");
    }

    fn test_entry(tag: &str, dir_mtime: u64) -> DirFirstEntry {
        DirFirstEntry {
            dir_mtime,
            path: PathBuf::from(tag),
            file_mtime: 0,
            file_len: 0,
            stamp: format!("{tag}:0"),
        }
    }

    #[test]
    fn dir_first_cache_evicts_oldest_only_and_keeps_hot() {
        let cases = [(None, "a", "b"), (Some("a"), "b", "a"), (Some("b"), "a", "b"), (Some("c"), "a", "c")];
        for (touch, evicted, kept) in cases {
            let mut c = DirFirstCache::new(3);
            for k in ["a", "b", "c"] {
                c.insert((k.into(), 0), test_entry(k, 1));
            }
            if let Some(t) = touch {
                assert!(c.get(&(t.into(), 0)).is_some(), "热点必须命中: {t}");
            }
            c.insert(("d".into(), 0), test_entry("d", 1));
            assert_eq!(c.len(), 3, "超容量只淘汰部分，不清空整表");
            assert!(!c.map.contains_key(&(evicted.into(), 0)), "最旧项淘汰: {evicted}");
            assert!(c.map.contains_key(&(kept.into(), 0)), "热点项保留: {kept}");
        }
    }

    #[test]
    fn cached_jpeg_response_revalidates() {
        let resp = cached_jpeg_response(vec![0xff, 0xd8, 0xff, 0xe0]);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-cache");
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "image/jpeg");
    }

    #[test]
    fn respond_headers_revalidate_on_all_paths() {
        // 目录书首次生成、目录书缓存命中、单文件回源三条路径都必须 no-cache
        let root = std::env::temp_dir().join(format!("mh-thumb-nocache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let book = root.join("book");
        std::fs::create_dir_all(&book).unwrap();
        let img = book.join("000.jpg");
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe0];
        jpeg.extend(vec![7u8; 256]);
        std::fs::write(&img, &jpeg).unwrap();
        let data = root.join("data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(
            data.join("config.json"),
            serde_json::to_vec(&serde_json::json!({"mangaRoot": root.to_string_lossy()})).unwrap(),
        )
        .unwrap();
        let state = AppState::with_cloud(
            std::path::PathBuf::from("web"),
            data,
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
        );
        for _ in 0..2 {
            let resp = respond(&state, &book, 0, &book.to_string_lossy(), "无封面", 300, true);
            assert_eq!(resp.status(), StatusCode::OK);
            assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-cache");
        }
        let resp = respond(&state, &img, 0, &img.to_string_lossy(), "无封面", 300, true);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CACHE_CONTROL], "no-cache");
        // 404 保持原状：不带缓存头
        let missing = root.join("nope");
        let resp = respond(&state, &missing, 0, &missing.to_string_lossy(), "无封面", 300, true);
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert!(resp.headers().get(header::CACHE_CONTROL).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn invalidate_all_still_clears_whole_dir_cache() {
        if let Ok(mut g) = DIR_FIRST_CACHE.lock() {
            g.insert(("invalidate-a".into(), 0), test_entry("a", 1));
            g.insert(("invalidate-b".into(), 0), test_entry("b", 1));
            assert!(g.len() >= 2);
        }
        invalidate_all();
        if let Ok(g) = DIR_FIRST_CACHE.lock() {
            assert_eq!(g.len(), 0, "手动 invalidate_all 仍然全清");
        }
    }
}
