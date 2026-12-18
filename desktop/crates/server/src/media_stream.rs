//! `GET /api/anime/stream?path=` —— 本地视频按 Range 直出。
//!
//! 为什么需要：网页版没有进程内 libmpv，浏览器只能拿一个 URL 自己播。
//! 桌面壳不走这条路（它直接读盘、交给 libmpv），所以这里**不做转码、不插帧**。
//!
//! 三条约束：
//!
//! 1. **只放行动画扫描根下的文件**（`anime::anime_scan_roots`）。这个端点会把整个
//!    文件吐出去，路径校验漏了就是"任意文件下载"，比图片接口危险得多。
//! 2. **Range 交给 `ServeFile`**（tower-http 的 fs 服务）。自己解析 `bytes=`
//!    在 `bytes=-N`、越界、多段上很容易写错，而 `<video>` 拖动进度就靠它。
//! 3. **不按扩展名拒绝**：能不能解是浏览器的事。mkv 里也有 H.264，
//!    Chrome 能不能吃不由我们猜；这里只保证"给得出去"。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Query, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use tower::ServiceExt;
use tower_http::services::ServeFile;

use mh_core::anime;
use mh_core::paths::is_under_any_root;

use crate::state::AppState;

/// 路径是否在动画库的扫描范围内（解析符号链接与 `..` 穿越）。
fn allowed(state: &AppState, p: &std::path::Path) -> bool {
    let cfg = state.store.config();
    let roots = anime::anime_scan_roots(&cfg, &state.data_dir);
    is_under_any_root(p, &roots)
}

/// 校验动画直出/开播路径：存在的文件且位于动画库扫描根内。
pub(crate) fn is_allowed_anime_file(state: &AppState, p: &std::path::Path) -> bool {
    p.is_file() && allowed(state, p)
}

pub async fn get_stream(
    State(state): State<Arc<AppState>>,
    Query(params): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    let path = params.get("path").cloned().unwrap_or_default();
    if path.trim().is_empty() {
        return crate::json_err(StatusCode::BAD_REQUEST, "缺 path 参数");
    }
    let p = PathBuf::from(path.trim());
    if !p.is_file() {
        return crate::json_err(StatusCode::NOT_FOUND, "文件不在了");
    }
    if !allowed(&state, &p) {
        return crate::json_err(StatusCode::FORBIDDEN, "路径不在动画库范围内");
    }

    // `ServeFile` 自带 Range / If-Modified-Since / Content-Type（按扩展名）。
    // 它对 URI 的 path 部分不感兴趣（文件在构造时就定死了），所以这里直接交给它。
    match ServeFile::new(&p).oneshot(req).await {
        Ok(resp) => resp.into_response(),
        Err(e) => {
            tracing::warn!(error = %e, "视频直出失败");
            crate::json_err(StatusCode::INTERNAL_SERVER_ERROR, "读文件失败")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::NullHost;
    use serde_json::json;

    fn state(tag: &str) -> (Arc<AppState>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("mh-stream-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("data")).unwrap();
        let st = AppState::with_store(
            dir.join("web"),
            dir.join("data"),
            Arc::new(NullHost),
            crate::state::open_store(&dir.join("data")),
            crate::auth::Auth::disabled(),
        );
        (st, dir)
    }

    #[test]
    fn roots_come_from_anime_scan_roots_not_manga() {
        let (st, dir) = state("roots");
        // 默认动画根是 `<data>/../download`，不在 `<data>` 里
        let inside = dir.join("download").join("a.mp4");
        std::fs::create_dir_all(inside.parent().unwrap()).unwrap();
        std::fs::write(&inside, b"x").unwrap();
        assert!(allowed(&st, &inside));

        let outside = dir.join("elsewhere").join("b.mp4");
        std::fs::create_dir_all(outside.parent().unwrap()).unwrap();
        std::fs::write(&outside, b"x").unwrap();
        assert!(!allowed(&st, &outside), "库外文件必须拒绝");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prefix_confusion_is_rejected() {
        // `download2` 不是 `download` 的子目录：只做字符串前缀会误放行
        let (st, dir) = state("prefix");
        let sibling = dir.join("download2").join("a.mp4");
        std::fs::create_dir_all(sibling.parent().unwrap()).unwrap();
        std::fs::write(&sibling, b"x").unwrap();
        assert!(!allowed(&st, &sibling));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn traversal_outside_root_is_rejected() {
        let (st, dir) = state("traversal");
        let dl = dir.join("download");
        let outside = dir.join("elsewhere").join("b.mp4");
        std::fs::create_dir_all(&dl).unwrap();
        std::fs::create_dir_all(outside.parent().unwrap()).unwrap();
        std::fs::write(&outside, b"x").unwrap();
        let traversal = dl.join("..").join("elsewhere").join("b.mp4");
        assert!(!allowed(&st, &traversal));
        assert!(!is_allowed_anime_file(&st, &traversal));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn missing_path_is_400_and_unknown_file_is_404() {
        let (st, dir) = state("code");
        let r = get_stream(
            State(st.clone()),
            Query(HashMap::new()),
            Request::new(axum::body::Body::empty()),
        )
        .await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);

        let mut q = HashMap::new();
        q.insert("path".to_string(), json!("C:/nope/x.mp4").as_str().unwrap().to_string());
        let r = get_stream(
            State(st),
            Query(q),
            Request::new(axum::body::Body::empty()),
        )
        .await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
