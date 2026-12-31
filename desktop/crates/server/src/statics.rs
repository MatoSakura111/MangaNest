//! 静态文件：`web/` 目录 + `index.html` 的垫片注入。
//!
//! 两个设计点：
//! 1. **注入发生在 HTTP 响应层，不改 `web/index.html` 本身。**
//!    `web/` 是只读输入；在响应时插一行 `<script>` 既不弄脏
//!    仓库，也不用在每个页面里各写一遍。
//! 2. **路径必须先解码再判穿越**，否则 `%2e%2e%2f` 能读到库外文件。

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, RwLock};

use axum::body::Body;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

use crate::mime;
use crate::state::AppState;

struct CachedStatic {
    etag: String,
    body: axum::body::Bytes,
    last_used: AtomicU64,
}

/// 静态资源内存缓存：按 `(path, etag)` 命中，冷重载免 75+ 次磁盘读与 HTML 垫片重拼。
static STATIC_CACHE: LazyLock<RwLock<HashMap<PathBuf, CachedStatic>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

/// 容量上限与单次淘汰条数：超限只淘汰最旧的一批，不清空整表（避免下一批请求集中重读）。
const STATIC_CACHE_MAX: usize = 256;
const STATIC_CACHE_EVICT: usize = 32;
/// 静态缓存总字节上限：条目数有界但单文件可达 2MB，按字节封顶防大图/大数据把宿主堆撑大。
const STATIC_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
static STATIC_TICK: AtomicU64 = AtomicU64::new(0);

fn next_tick() -> u64 {
    STATIC_TICK.fetch_add(1, Ordering::Relaxed)
}

/// 淘汰最旧的 `count` 条，返回释放的字节数。
fn evict_oldest(g: &mut HashMap<PathBuf, CachedStatic>, count: usize) -> usize {
    let mut oldest: Vec<(u64, PathBuf)> = g
        .iter()
        .map(|(k, v)| (v.last_used.load(Ordering::Relaxed), k.clone()))
        .collect();
    oldest.sort_by_key(|(t, _)| *t);
    let mut freed = 0usize;
    for (_, k) in oldest.into_iter().take(count) {
        if let Some(old) = g.remove(&k) {
            freed = freed.saturating_add(old.body.len());
        }
    }
    freed
}

fn insert_cached(
    g: &mut HashMap<PathBuf, CachedStatic>,
    key: PathBuf,
    etag: &str,
    body: axum::body::Bytes,
) {
    if body.len() > STATIC_CACHE_MAX_BYTES {
        return;
    }
    if let Some(old) = g.remove(&key) {
        drop(old);
    }
    let mut used: usize = g.values().map(|c| c.body.len()).sum();
    if !g.is_empty() && g.len() >= STATIC_CACHE_MAX {
        let evict = STATIC_CACHE_EVICT.min(g.len().saturating_sub(1));
        used = used.saturating_sub(evict_oldest(g, evict));
    }
    while !g.is_empty() && used.saturating_add(body.len()) > STATIC_CACHE_MAX_BYTES {
        used = used.saturating_sub(evict_oldest(g, 1));
    }
    g.insert(
        key,
        CachedStatic {
            etag: etag.to_string(),
            body,
            last_used: AtomicU64::new(next_tick()),
        },
    );
}

/// 垫片脚本路径。
pub const SHIM_PATH: &str = "/__mh_shim.js";

/// 最小可用 CSP：允许本地回环、内联启动脚本与第三方封面/流媒体，
/// 同时禁止 `<object>`/`<base>` 劫持、iframe 嵌套和外部脚本注入。
pub const STATIC_CSP: &str = "default-src 'self' http://127.0.0.1:* http://localhost:* https: data: blob:; script-src 'self' 'unsafe-inline' http://127.0.0.1:* http://localhost:*; worker-src 'self' blob: http://127.0.0.1:* http://localhost:*; style-src 'self' 'unsafe-inline' http://127.0.0.1:* http://localhost:* https:; img-src 'self' http: https: data: blob:; media-src 'self' http: https: data: blob:; font-src 'self' data: https:; connect-src 'self' http: https: ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

/// 非运行时文件黑名单：拒绝开发文档、备份与测试脚本被本地 HTTP 暴露。
/// `licenses/` 下的许可说明文件需要随应用展示，予以放行。
fn is_blocked_static(rel: &Path) -> bool {
    let lower_name = rel
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if lower_name.ends_with(".bak")
        || lower_name.contains(".bak-")
        || lower_name.contains(".bak.")
        || lower_name.ends_with(".old")
        || lower_name.ends_with(".log")
        || lower_name.ends_with(".tmp")
        || lower_name.ends_with(".test.js")
    {
        return true;
    }
    if lower_name.ends_with(".md") {
        let in_licenses = rel
            .components()
            .next()
            .and_then(|c| c.as_os_str().to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("licenses"));
        return !in_licenses;
    }
    false
}

/// 在 `</head>` 前插入垫片（若已存在则原样返回，避免重复注入）。
pub fn inject_shim(html: &str) -> String {
    if html.contains(SHIM_PATH) {
        return html.to_string();
    }
    let tag = format!("<script src=\"{SHIM_PATH}\"></script>");
    match html.find("</head>") {
        Some(pos) => {
            let mut s = String::with_capacity(html.len() + tag.len());
            s.push_str(&html[..pos]);
            s.push_str(&tag);
            s.push_str(&html[pos..]);
            s
        }
        None => format!("{tag}{html}"),
    }
}

/// 把 URL 路径变成一个**保证在 `web_root` 之下**的相对路径。
///
/// 返回 `None` 表示这是穿越尝试（或非法编码）——调用方回 404，不要回 403
/// （403 等于告诉扫描器"这路径存在"）。
pub fn safe_join(web_root: &Path, url_path: &str) -> Option<PathBuf> {
    let decoded = percent_encoding::percent_decode_str(url_path)
        .decode_utf8()
        .ok()?;
    let trimmed = decoded.trim_start_matches('/');
    let rel = Path::new(trimmed);

    // 逐段检查：只允许普通段（`..`、根、前缀一律拒绝）
    for comp in rel.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return None,
        }
    }

    // 根目录请求 → index.html
    if trimmed.is_empty() {
        return Some(web_root.join("index.html"));
    }
    if is_blocked_static(rel) {
        return None;
    }
    Some(web_root.join(rel))
}

/// 提供静态文件（支持强 ETag + 304 Not Modified）。
pub async fn serve(state: &AppState, url_path: &str, req_headers: &axum::http::HeaderMap) -> Response {
    let Some(mut file) = safe_join(&state.web_root, url_path) else {
        return not_found();
    };

    let md = match tokio::fs::metadata(&file).await {
        Ok(m) if m.is_dir() => {
            file = file.join("index.html");
            tokio::fs::metadata(&file).await.ok()
        }
        Ok(m) => Some(m),
        Err(_) => None,
    };

    /* 文件不存在：预烤封面缺本地图时 302 到网页版 CDN，其余直接 404。
       （安装包刻意不带 255MB 的 `web/prebaked/covers/`；详见 prebaked_cover_redirect。） */
    if md.is_none() {
        return prebaked_cover_redirect(url_path).unwrap_or_else(not_found);
    }

    let name = file.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let is_html = name.ends_with(".html") || name.ends_with(".htm");

    let etag = md.as_ref().map(|m| {
        let mt = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        if is_html {
            format!("\"{:x}-{:x}-s\"", mt, m.len())
        } else {
            format!("\"{:x}-{:x}\"", mt, m.len())
        }
    });

    if let (Some(tag), Some(inm)) = (
        etag.as_deref(),
        req_headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()),
    ) {
        if inm.trim() == tag || inm.split(',').any(|s| s.trim() == tag) {
            let mut resp = StatusCode::NOT_MODIFIED.into_response();
            if let Ok(hv) = HeaderValue::from_str(tag) {
                resp.headers_mut().insert(header::ETAG, hv);
            }
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            return resp;
        }
    }

    let body_bytes = if let Some(tag) = etag.as_deref() {
        STATIC_CACHE.read().ok().and_then(|g| {
            g.get(&file).filter(|c| c.etag == tag).map(|c| {
                c.last_used.store(next_tick(), Ordering::Relaxed);
                c.body.clone()
            })
        })
    } else {
        None
    };

    let body = if let Some(cached) = body_bytes {
        Body::from(cached)
    } else {
        let bytes = match tokio::fs::read(&file).await {
            Ok(b) => b,
            Err(e) => {
                // 找不到是真的找不到（favicon 之类），用 debug 级别，不刷日志
                tracing::debug!(path = %file.display(), error = %e, "静态文件读不到");
                return not_found();
            }
        };
        let prepared: axum::body::Bytes = if is_html {
            match String::from_utf8(bytes) {
                Ok(html) => axum::body::Bytes::from(inject_shim(&html)),
                Err(e) => {
                    tracing::warn!(path = %file.display(), error = %e, "HTML 不是 UTF-8，原样返回");
                    axum::body::Bytes::from(e.into_bytes())
                }
            }
        } else {
            axum::body::Bytes::from(bytes)
        };
        if let Some(tag) = etag.as_deref() {
            /* 预烤封面/弹幕是内容寻址的静态资源，WebView2 自己有磁盘缓存；
               放进宿主堆只会和渲染进程重复占内存，这里不缓存。 */
            let cacheable = !url_path.starts_with("/prebaked/");
            if cacheable && prepared.len() <= 2 * 1024 * 1024 {
                if let Ok(mut g) = STATIC_CACHE.write() {
                    insert_cached(&mut g, file.clone(), tag, prepared.clone());
                }
            }
        }
        Body::from(prepared)
    };

    let mime_type = mime::for_path(name);
    let mut resp = Response::new(body);
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(mime_type),
    );
    if let Some(tag) = etag.as_deref() {
        if let Ok(hv) = HeaderValue::from_str(tag) {
            resp.headers_mut().insert(header::ETAG, hv);
        }
    }
    if is_html {
        resp.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(STATIC_CSP));
    }
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    resp
}

/// 本地缺预烤封面 → 302 到网页版静态资源（只认清洗后的 basename，拒绝目录穿越）。
fn prebaked_cover_redirect(url_path: &str) -> Option<Response> {
    let rest = url_path.strip_prefix("/prebaked/covers/")?;
    if crate::anime_covers::prebaked_name(rest) != Some(rest) {
        return None;
    }
    let url = format!(
        "{}/prebaked/covers/{}",
        crate::anime_covers::WEB_PREBAKED_ORIGIN,
        rest
    );
    Some(axum::response::Redirect::temporary(&url).into_response())
}

fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        "404 not found",
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shim_is_injected_once_before_head_close() {
        let html = "<html><head><title>t</title></head><body>x</body></html>";
        let out = inject_shim(html);
        assert!(out.contains(SHIM_PATH));
        assert_eq!(out.matches(SHIM_PATH).count(), 1);
        assert!(
            out.find(SHIM_PATH).unwrap() < out.find("</head>").unwrap(),
            "必须在 </head> 之前"
        );
        // 二次注入不重复
        let twice = inject_shim(&out);
        assert_eq!(twice.matches(SHIM_PATH).count(), 1);
    }

    #[test]
    fn shim_prepends_when_no_head() {
        let out = inject_shim("<div>x</div>");
        assert!(out.starts_with("<script src="));
    }

    #[test]
    fn static_cache_evicts_oldest_partial_not_all() {
        let mut g: HashMap<PathBuf, CachedStatic> = HashMap::new();
        for i in 0..STATIC_CACHE_MAX {
            insert_cached(
                &mut g,
                PathBuf::from(format!("f{i}.js")),
                "e",
                axum::body::Bytes::from_static(b"x"),
            );
        }
        assert_eq!(g.len(), STATIC_CACHE_MAX);
        // 访问最旧项，刷新其最近使用时间
        if let Some(c) = g.get(Path::new("f0.js")) {
            c.last_used.store(next_tick(), Ordering::Relaxed);
        }
        insert_cached(
            &mut g,
            PathBuf::from("new.js"),
            "e",
            axum::body::Bytes::from_static(b"x"),
        );
        assert!(g.len() < STATIC_CACHE_MAX, "超限应淘汰部分而非保留全表");
        assert!(g.len() > STATIC_CACHE_MAX / 2, "不得整表清空");
        assert!(g.contains_key(Path::new("new.js")));
        assert!(g.contains_key(Path::new("f0.js")), "最近访问项不应被淘汰");
        assert!(!g.contains_key(Path::new("f1.js")), "最旧未访问项应被淘汰");
        let last = PathBuf::from(format!("f{}.js", STATIC_CACHE_MAX - 1));
        assert!(g.contains_key(&last), "最新项应保留");
    }

    #[test]
    fn static_cache_respects_byte_budget() {
        let mut g: HashMap<PathBuf, CachedStatic> = HashMap::new();
        let chunk = axum::body::Bytes::from(vec![0u8; 4 * 1024 * 1024]);
        for i in 0..5 {
            insert_cached(
                &mut g,
                PathBuf::from(format!("big{i}.bin")),
                "e",
                chunk.clone(),
            );
        }
        let total: usize = g.values().map(|c| c.body.len()).sum();
        assert!(total <= STATIC_CACHE_MAX_BYTES, "总字节必须受限：{total}");
        assert!(g.contains_key(Path::new("big4.bin")), "新插入项应保留");
        assert!(!g.contains_key(Path::new("big0.bin")), "最旧项应被淘汰");
        // 超过总预算的单个文件直接不入缓存
        let huge = axum::body::Bytes::from(vec![0u8; STATIC_CACHE_MAX_BYTES + 1]);
        insert_cached(&mut g, PathBuf::from("huge.bin"), "e", huge);
        assert!(!g.contains_key(Path::new("huge.bin")));
    }

    #[test]
    fn rejects_traversal() {
        let root = Path::new("C:/app/web");
        assert!(safe_join(root, "/../secret.txt").is_none());
        assert!(safe_join(root, "/%2e%2e/secret.txt").is_none());
        assert!(safe_join(root, "/a/../../b").is_none());
        assert!(safe_join(root, "/C:/Windows/win.ini").is_none());
    }

    /// 安装包不带 covers/：直连 `/prebaked/covers/<name>` 缺文件时必须 302 到网页版，
    /// 不能 404；但穿越路径不能给重定向。
    #[test]
    fn missing_prebaked_cover_redirects_to_web_cdn() {
        let resp = prebaked_cover_redirect("/prebaked/covers/604826_2XWRN.jpg").expect("应重定向");
        assert!(resp.status().is_redirection());
        let loc = resp
            .headers()
            .get(axum::http::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert_eq!(
            loc,
            "https://manganest-web.pages.dev/prebaked/covers/604826_2XWRN.jpg"
        );
        assert!(prebaked_cover_redirect("/prebaked/covers/../secret.txt").is_none());
        assert!(prebaked_cover_redirect("/prebaked/covers/").is_none());
        assert!(prebaked_cover_redirect("/prebaked/tags/index.json").is_none());
    }

    #[test]
    fn maps_normal_paths() {
        let root = Path::new("C:/app/web");
        assert_eq!(
            safe_join(root, "/css/01-base.css").unwrap(),
            PathBuf::from("C:/app/web/css/01-base.css")
        );
        // 根路径 → index.html
        assert_eq!(safe_join(root, "/").unwrap(), PathBuf::from("C:/app/web/index.html"));
        // licenses/ 下的许可文档允许访问
        assert_eq!(
            safe_join(root, "/licenses/THIRD_PARTY_NOTICES.md").unwrap(),
            PathBuf::from("C:/app/web/licenses/THIRD_PARTY_NOTICES.md")
        );
    }

    #[test]
    fn rejects_non_runtime_files() {
        let root = Path::new("C:/app/web");
        assert!(safe_join(root, "/AGENTS.md").is_none());
        assert!(safe_join(root, "/sub/AGENTS.md").is_none());
        assert!(safe_join(root, "/core.js.bak").is_none());
        assert!(safe_join(root, "/core.js.bak-123").is_none());
        assert!(safe_join(root, "/debug.log").is_none());
        assert!(safe_join(root, "/player/input.test.js").is_none());
    }
}
