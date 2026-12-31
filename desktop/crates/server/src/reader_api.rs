//! 阅读器三件套：`/api/reader/book`、`/page`、`/arch`。
//!
//! 与 `api_books.h_reader_book / h_reader_page / h_reader_arch` 对齐。
//!
//! 两个关键契约：
//!
//! 1. **`book` 必须在排版之前给出每页的 `w`/`h`**（K13/C13）。前端等图片
//!    `load` 完再记尺寸，就会"翻到宽页才重排"——界面看到的是先小后大、突然缩放。
//!    尺寸只读文件头不解码（`render::image_size`，一张约 0.5 ms）。
//! 2. **`arch` 的 `idx` 是"这一话里的第几页"**（分话书的 `archiveRange` 是开区间），
//!    越界要回 404 并说清共几页。
//!
//! ⚠ 现版 `page` 有 `READ_MAX = 2600` 的降采样（库里 4480×3360 的 RGBA PNG
//!    解码要 104 MB）。这里先**直出原图**，降采样留到 P2e —— 先保证能翻，
//!    再谈翻得快。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use mh_core::media;
use mh_core::paths::norm_path;
use mh_core::render;

use crate::state::AppState;

/// 预热多少页。8 页 ≈ 4.7 MB 磁盘 + 5 秒后台 CPU（release）；再多就是浪费。
const WARM_PAGES: usize = 8;

/// 后台把前 N 页缩好放缓存。
///
/// 三条约束：
/// - **不阻塞响应**（`tokio::spawn`）
/// - **同一本书只排一次**（`state.warming`）
/// - **顺序做、一次一页**（并发解码 8 张 1 亿像素的图会把内存打爆）
fn warm_pages(state: Arc<AppState>, book_id: u64, pages: &[Value], n: usize) {
    {
        let Ok(mut g) = state.warming.write() else { return };
        if !g.insert(book_id) {
            return; // 已经在预热了
        }
    }

    let targets: Vec<PathBuf> = pages
        .iter()
        .take(n)
        .filter_map(|p| p.get("local").and_then(Value::as_str))
        .map(PathBuf::from)
        .collect();
    if targets.is_empty() {
        if let Ok(mut g) = state.warming.write() {
            g.remove(&book_id);
        }
        return;
    }

    tokio::spawn(async move {
        let t0 = std::time::Instant::now();
        let mut done = 0usize;
        for p in targets {
            let st = state.clone();
            let ok = tokio::task::spawn_blocking(move || warm_one(&st, &p))
                .await
                .unwrap_or(false);
            if ok {
                done += 1;
            }
        }
        if let Ok(mut g) = state.warming.write() {
            g.remove(&book_id);
        }
        tracing::debug!(book_id, done, ms = t0.elapsed().as_millis(), "阅读页预热完成");
    });
}

/// 缩一页并落缓存。已经缓存过就直接返回 true。
fn warm_one(state: &AppState, p: &Path) -> bool {
    let dim = match render::image_size(p) {
        Some(d) => d,
        None => return false,
    };
    if dim.0.max(dim.1) <= render::READ_MAX {
        return true; // 小图本来就直接给，不用预热
    }
    let stamp = std::fs::metadata(p)
        .ok()
        .map(|m| {
            let mt = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{mt}:{}", m.len())
        })
        .unwrap_or_default();
    let key = mh_core::thumbs::cache_key(
        &norm_path(&p.to_string_lossy()),
        &stamp,
        render::READ_MAX,
    );
    if state.reads.get_cached(&key).is_some() {
        return true;
    }
    match render::page_bytes(p, render::READ_MAX) {
        Some(data) => {
            state.reads.put_raw(&key, &data);
            true
        }
        None => false,
    }
}

fn err(status: StatusCode, msg: &str) -> Response {
    (status, axum::Json(json!({ "error": msg }))).into_response()
}

/// 路径守卫：必须在某个扫描根之下。
fn allowed(state: &AppState, p: &Path) -> bool {
    let cfg = state.store.config_arc();
    let roots = mh_core::library::scan_roots(&cfg);
    mh_core::paths::is_under_any_root(p, &roots)
}

/// 找书（跨所有扫描根）。
///
/// 热路径先查只读缓存（任意年龄、绝不触发扫描）；缓存里找不到才走
/// `snapshot(..., true)`（允许 stale + 后台刷新），避免 TTL 一过期就同步扫全库。
async fn find_book(state: &AppState, id: &str) -> Option<mh_core::library::Book> {
    let cfg = state.store.config();
    for r in mh_core::library::scan_roots(&cfg) {
        let svc = state.library.clone();
        let p = PathBuf::from(&r);
        if let Some(snap) = svc.cached(&p) {
            if let Some(b) = snap.find_by_id(id) {
                return Some(b.clone());
            }
        }
        let Ok(snap) = tokio::task::spawn_blocking(move || svc.snapshot(&p, true)).await else {
            continue;
        };
        if let Some(b) = snap.find_by_id(id) {
            return Some(b.clone());
        }
    }
    None
}

/// 归档条目表轻量 LRU 缓存（最多 16 本），避免翻页时重复开包/启 tar.exe。
fn arch_entries_cached(path: &Path) -> Arc<Vec<String>> {
    use std::collections::VecDeque;
    use std::sync::{Mutex, OnceLock};
    type Key = (String, u64, u64);
    static LRU: OnceLock<Mutex<VecDeque<(Key, Arc<Vec<String>>)>>> = OnceLock::new();

    let md = std::fs::metadata(path).ok();
    let mtime = md
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let size = md.as_ref().map(|m| m.len()).unwrap_or(0);
    let key = (norm_path(&path.to_string_lossy()), mtime, size);

    let lock = LRU.get_or_init(|| Mutex::new(VecDeque::with_capacity(16)));
    if size > 0 {
        let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = q.iter().position(|(k, _)| *k == key) {
            if let Some(entry) = q.remove(pos) {
                let res = Arc::clone(&entry.1);
                q.push_back(entry);
                return res;
            }
        }
    }
    let list = Arc::new(media::archive_entries(path));
    if size > 0 && !list.is_empty() {
        let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
        if q.len() >= 16 {
            q.pop_front();
        }
        q.push_back((key, Arc::clone(&list)));
    }
    list
}

/// `GET /api/reader/book?id=`
pub async fn get_book(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let id = params.get("id").cloned().unwrap_or_default();
    if id.trim().is_empty() {
        return err(StatusCode::BAD_REQUEST, "缺 id 参数");
    }
    let Some(b) = find_book(&state, &id).await else {
        let cfg = state.store.config();
        if let Some(wb) = crate::webdav::find_manga_book(&cfg, &id).await {
            let imgs = crate::webdav::list_book_images(&cfg, &wb.path).await;
            let pages: Vec<Value> = imgs.into_iter().map(|p| json!({ "local": p })).collect();
            return axum::Json(json!({
                "id": wb.id,
                "title": wb.title,
                "pages": pages,
                "total": pages.len(),
                "note": "",
                "pageUrl": "",
                "source": "local",
            }))
            .into_response();
        }
        return err(StatusCode::NOT_FOUND, &format!("找不到这本书（id={id}）"));
    };

    // 分话书：`path` 是虚拟路径，真实文件在 `archiveSrc`
    let src = if b.archive_src.is_empty() {
        PathBuf::from(&b.path)
    } else {
        PathBuf::from(&b.archive_src)
    };

    let mut pages: Vec<Value> = Vec::new();
    let mut note = String::new();

    if b.archive_file {
        let kind = if b.archive_kind.is_empty() {
            media::arch_kind(&src.to_string_lossy()).to_string()
        } else {
            b.archive_kind.clone()
        };
        if matches!(kind.as_str(), "zip" | "tar" | "rar" | "7z") {
            let svc_src = src.clone();
            let entries = match tokio::task::spawn_blocking(move || arch_entries_cached(&svc_src)).await
            {
                Ok(e) => e,
                Err(_) => Arc::new(Vec::new()),
            };
            // 分话：只给这一话的区间（开区间）。没拆就整本。
            let (from, to) = match (b.archive_range.first(), b.archive_range.get(1)) {
                (Some(a), Some(z)) if z > a => (*a, (*z).min(entries.len())),
                _ => (0, entries.len()),
            };
            for i in from..to {
                pages.push(json!({"arch": src.to_string_lossy(), "idx": i}));
            }
        } else if kind == "pdf" {
            // 漫画 PDF 绝大多数是"一页一张 JPEG"：扫一次拿到页索引就能逐页读，
            // 不需要 pdfium。扫不出页（JPX/CCITT 等）就明说，不给空白。
            let pdf = Arc::clone(&state.pdf);
            let p2 = src.clone();
            let n = tokio::task::spawn_blocking(move || pdf.count(&p2))
                .await
                .unwrap_or(0);
            if n == 0 {
                note = "这本 PDF 里没有可读的 JPEG 页（可能是 JPX/CCITT 编码，需要渲染引擎）"
                    .into();
            } else {
                for i in 0..n {
                    pages.push(json!({"arch": src.to_string_lossy(), "idx": i}));
                }
            }
        } else {
            note = format!("不认识的归档格式：{kind}");
        }
    } else {
        // 目录书：每页带 w/h（宽页独占一屏的前提），全部放进 spawn_blocking
        let dir = src.clone();
        pages = tokio::task::spawn_blocking(move || {
            let files = media::list_images(&dir);
            files
                .into_iter()
                .map(|p| {
                    let mut item = json!({ "local": p.to_string_lossy() });
                    if let Some((w, h)) = render::image_size(&p) {
                        item["w"] = json!(w);
                        item["h"] = json!(h);
                    }
                    item
                })
                .collect()
        })
        .await
        .unwrap_or_default();
    }

    // 打开一本书就把前几页先缩好：翻页全是缓存命中（2~3 ms 而不是 600 ms）。
    // 现版同样有这一步（cloudimg.Warmer / 本机 reads 预热）。
    if !b.archive_file && !pages.is_empty() {
        warm_pages(state.clone(), b.id, &pages, WARM_PAGES);
    }

    axum::Json(json!({
        "id": b.id,
        "title": b.title,
        "pages": pages,
        "total": pages.len(),
        "note": note,
        "pageUrl": "",     // 云端阅读页地址（P3 填）
        "source": if b.cloud_only { "cloud" } else { "local" },
    }))
    .into_response()
}

/// `GET /api/reader/page?path=` —— 一页（目录书）。
///
/// `i` / `n` 是"这一页在书里第几张、共几张"，现版用它决定要不要进读缓存
/// （只缓存前 35%）。Rust 侧暂时没有读缓存（直出原图），参数收下但不使用。
pub async fn get_page(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let path = params.get("path").cloned().unwrap_or_default();
    if path.trim().is_empty() {
        return err(StatusCode::BAD_REQUEST, "缺 path 参数");
    }
    if crate::webdav::is_webdav_path(&path) {
        let cfg = state.store.config();
        return match crate::webdav::fetch_bytes(&cfg, &path).await {
            Ok((data, ct)) => (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, HeaderValue::from_str(&ct).unwrap_or_else(|_| HeaderValue::from_static("image/jpeg"))),
                    (header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=600")),
                ],
                Body::from(data),
            )
                .into_response(),
            Err(e) => err(StatusCode::BAD_GATEWAY, &e),
        };
    }
    let st = Arc::clone(&state);
    let path_s = path.clone();
    let got = tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(&path_s);
        if !allowed(&st, &p) {
            return Err(err(StatusCode::FORBIDDEN, "路径不在允许的根目录内"));
        }
        if !p.is_file() {
            return Err(err(StatusCode::NOT_FOUND, &format!("文件不存在：{path_s}")));
        }
        let dim = render::image_size(&p);
        let over = dim
            .map(|(w, h)| w.max(h) > render::READ_MAX)
            .unwrap_or(false);
        if !over {
            return match std::fs::read(&p) {
                Ok(data) => Ok(image_response(&data, &p)),
                Err(e) => Err(err(StatusCode::INTERNAL_SERVER_ERROR, &format!("读不出来：{e}"))),
            };
        }
        let stamp = std::fs::metadata(&p)
            .ok()
            .map(|m| {
                let mt = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                format!("{mt}:{}", m.len())
            })
            .unwrap_or_default();
        let key = mh_core::thumbs::cache_key(&norm_path(&path_s), &stamp, render::READ_MAX);
        if let Some(hit) = st.reads.get_cached(&key) {
            return Ok(jpeg_response(hit));
        }
        match render::page_bytes(&p, render::READ_MAX) {
            Some(data) => {
                st.reads.put_raw(&key, &data);
                Ok(jpeg_response(data))
            }
            None => Err(err(StatusCode::INTERNAL_SERVER_ERROR, "这一页缩不出来")),
        }
    })
    .await;

    match got {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "读取任务失败"),
    }
}

fn jpeg_response(data: Vec<u8>) -> Response {
    let mut resp = Response::new(Body::from(data));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("image/jpeg"),
    );
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=86400"),
    );
    resp
}

/// `GET /api/reader/arch?path=&idx=` —— 归档里的一页（zip 与 pdf 共用）。
pub async fn get_arch(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let path = params.get("path").cloned().unwrap_or_default();
    if path.trim().is_empty() {
        return err(StatusCode::BAD_REQUEST, "缺 path 参数");
    }
    let p = PathBuf::from(&path);
    if !allowed(&state, &p) {
        return err(StatusCode::FORBIDDEN, "路径不在允许的根目录内");
    }
    let idx: usize = params
        .get("idx")
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0);

    let kind = media::arch_kind(&path);
    if kind == "pdf" {
        let pdf = Arc::clone(&state.pdf);
        let p2 = p.clone();
        let got = tokio::task::spawn_blocking(move || pdf.page(&p2, idx)).await;
        return match got {
            Ok(Some(data)) => image_response(&data, &p),
            _ => err(
                StatusCode::NOT_FOUND,
                &format!("PDF 第 {idx} 页读不出来（可能不是 JPEG 编码）"),
            ),
        };
    }

    let p2 = p.clone();
    let got = tokio::task::spawn_blocking(move || {
        let entries = arch_entries_cached(&p2);
        if idx >= entries.len() {
            return Err((entries.len(), None));
        }
        match media::archive_read(&p2, &entries[idx]) {
            Some(data) => Ok(data),
            None => Err((entries.len(), Some(idx))),
        }
    })
    .await;

    match got {
        Ok(Ok(data)) => image_response(&data, &p),
        Ok(Err((total, Some(i)))) => err(
            StatusCode::NOT_FOUND,
            &format!("归档第 {i} 页读不出来（共 {total} 页）"),
        ),
        Ok(Err((total, None))) => err(
            StatusCode::NOT_FOUND,
            &format!("页号越界：{idx}（共 {total} 页）"),
        ),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, &format!("读取任务失败：{e}")),
    }
}

fn image_response(data: &[u8], path: &Path) -> Response {
    let mime = crate::mime::sniff(data)
        .unwrap_or_else(|| crate::mime::for_path(&path.to_string_lossy()));
    let mut resp = Response::new(Body::from(data.to_vec()));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    // 阅读页按 URL 缓存（path 不变内容就不变），但允许重验
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=86400"),
    );
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniff_prefers_magic() {
        let p = Path::new("a.png");
        assert_eq!(
            crate::mime::sniff(b"\xFF\xD8\xFF\xE0").unwrap_or(crate::mime::for_path("a.png")),
            "image/jpeg"
        );
        assert_eq!(crate::mime::for_path(&p.to_string_lossy()), "image/png");
    }

    fn png() -> Vec<u8> {
        let mut v = b"\x89PNG\r\n\x1a\n".to_vec();
        v.extend_from_slice(&[0, 0, 0, 13]);
        v.extend_from_slice(b"IHDR");
        v.extend_from_slice(&1u32.to_be_bytes());
        v.extend_from_slice(&1u32.to_be_bytes());
        v.extend_from_slice(&[8, 2, 0, 0, 0]);
        v
    }

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-reader-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn make_state(tag: &str, root: &Path) -> (Arc<AppState>, PathBuf) {
        let data = tmp(tag);
        let state = AppState::with_home(
            PathBuf::from("web"),
            data.clone(),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            data.join("online-home"),
        );
        let mut patch = serde_json::Map::new();
        patch.insert(
            "mangaRoot".into(),
            Value::String(root.to_string_lossy().to_string()),
        );
        state.store.save_config(&patch);
        (state, data)
    }

    #[test]
    fn find_book_hits_stale_cache_without_rescan() {
        let root = tmp("lib");
        let book = root.join("书一");
        std::fs::create_dir_all(&book).unwrap();
        std::fs::write(book.join("1.png"), png()).unwrap();
        let (state, data) = make_state("state-a", &root);

        // 预热缓存（首次打开允许同步建缓存）
        let snap = state.library.snapshot(&root, false);
        assert_eq!(snap.books.len(), 1);
        let id = snap.books[0].id.to_string();

        // 盘上新增一本并把缓存调旧到 TTL 之外
        let book2 = root.join("书二");
        std::fs::create_dir_all(&book2).unwrap();
        std::fs::write(book2.join("1.png"), png()).unwrap();
        state
            .library
            .backdate_for_test(&root, crate::library_service::TTL + std::time::Duration::from_secs(1));

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let got = rt.block_on(find_book(&state, &id));
        assert!(got.is_some(), "过期缓存里已有的书仍应能打开");
        assert_eq!(got.unwrap().id.to_string(), id);
        let after = state.library.cached(&root).unwrap();
        assert_eq!(after.books.len(), 1, "打开书不得同步触发全库重扫");

        // 未找到的书返回 None，同样不强制同步扫描
        let missing = rt.block_on(find_book(&state, "99999999"));
        assert!(missing.is_none());
        assert_eq!(
            state.library.cached(&root).unwrap().books.len(),
            1,
            "未命中也不得同步重扫"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&data);
    }
}
