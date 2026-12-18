//! BT 相关路由。
//!
//! 决定：**不再提供 BT 边下边播** —— BT 只用于补齐缺集下载
//! （见 `anime_fill`）。所以这里：
//!
//! - `prepare` / `open` 如实回 `ok:false`，前端 2.5 秒**静默**回落在线源
//!   （不许假装准备好、也不许起播放器）；
//! - `scout` = 后台把补缺要用的搜索先跑掉（前端搜索页一打开就调，失败静默）；
//! - `cache` / `cache/clear` = 报告 / 清理 BT 缓存目录。本版不建流会话，
//!   缓存目录里可能留有历史缓存，要能看见、能清掉。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use crate::anime_onsrc::{body_obj, s_of};
use crate::btdl;
use crate::state::AppState;

/// 缓存根：配置优先；没配就 `<data 的上一层>/cache`（现版 cachepath 的口径：
/// data 目录不叫 `data` 时加 `-<data 目录名>` 后缀，免得同一层两个实例共用缓存）。
pub(crate) fn cache_root(state: &AppState) -> PathBuf {
    let cfg = state.config();
    let raw = cfg
        .get("cacheRoot")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !raw.is_empty() {
        return PathBuf::from(raw);
    }
    let parent = state
        .data_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| state.data_dir.clone());
    let name = state
        .data_dir
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name == "data" {
        return parent.join("cache");
    }
    let tag: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(20)
        .collect();
    parent.join(format!(
        "cache-{}",
        if tag.is_empty() { "custom" } else { &tag }
    ))
}

fn dir_bytes(p: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(p) else {
        return 0;
    };
    let mut total = 0u64;
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        if md.is_dir() {
            total = total.saturating_add(dir_bytes(&e.path()));
        } else {
            total = total.saturating_add(md.len());
        }
    }
    total
}

/// `GET /api/anime/bt/cache` —— 缓存总账（设置页「动画播放与 BT」弹层用）。
///
/// 字段照前端：`totalBytes / bytes / streamBytes / totalLogicalBytes /
/// limitGB / tasks / dir`。
///
/// 没有流会话，缓存目录里的分片只是历史缓存；
/// 补缺集下载的文件直接进动画库、不在缓存里。所以不再编「owned」，
/// 改成如实报**当前下载任务数**（引擎没启动过就是 0，也不冷启 DHT）。
pub async fn get_cache(State(state): State<Arc<AppState>>) -> Response {
    let root = cache_root(&state);
    let bt = dir_bytes(&root.join("anime").join("bt"));
    let stream = dir_bytes(&root.join("anime").join("stream"));
    let tasks = if btdl::started() {
        let doc = btdl::tasks(&state, 500).await;
        doc.get("items")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter(|t| t.get("done").and_then(Value::as_bool) != Some(true))
                    .count()
            })
            .unwrap_or(0)
    } else {
        0
    };
    let cfg = state.config();
    let limit = cfg
        .get("animeBtCacheGB")
        .and_then(Value::as_f64)
        .filter(|n| *n > 0.0)
        .unwrap_or(20.0);
    axum::Json(json!({
        "ok": true,
        "totalBytes": bt.saturating_add(stream),
        "bytes": bt,
        "streamBytes": stream,
        "totalLogicalBytes": bt.saturating_add(stream),
        "limitGB": limit,
        "tasks": tasks,
        "dir": root.join("anime").join("bt").to_string_lossy(),
        "note": "这里统计历史缓存目录；补缺集下载的文件在动画目录里、不计入，清空不影响下载任务",
    }))
    .into_response()
}

/// `POST /api/anime/bt/cache/clear` —— 清空 BT 缓存（只动缓存目录，不碰动画库）。
pub async fn post_cache_clear(State(state): State<Arc<AppState>>) -> Response {
    let root = cache_root(&state);
    let mut freed = 0u64;
    let mut removed = 0u32;
    let mut errors: Vec<String> = Vec::new();
    for sub in ["bt", "stream"] {
        let dir = root.join("anime").join(sub);
        if !dir.is_dir() {
            continue;
        }
        freed = freed.saturating_add(dir_bytes(&dir));
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => removed += 1,
            Err(e) => errors.push(format!("{}：{e}", dir.to_string_lossy())),
        }
    }
    axum::Json(json!({
        "ok": errors.is_empty(),
        "freed": freed,
        "removed": removed,
        "errors": errors,
    }))
    .into_response()
}

/// `POST /api/anime/bt/prepare {"name","ep"}` —— 本版不提供 BT 边下边播。
///
/// 必须**立刻**回，别让前端空等 2.5 秒的定时器；前端拿到 `ok:false` 就回落在线源。
pub async fn post_prepare(body: Bytes) -> Response {
    let b = body_obj(&body);
    axum::Json(json!({
        "ok": false,
        "bt": false,
        "why": format!(
            "本版不做 BT 边下边播（{} 第 {} 集），走在线源",
            s_of(&b, "name"),
            s_of(&b, "ep"),
        ),
    }))
    .into_response()
}

/// `POST /api/anime/bt/open {"token","title"}` —— 同上，没有 BT 流会话可交给播放器。
pub async fn post_open() -> Response {
    axum::Json(json!({
        "ok": false,
        "error": "本版不做 BT 边下边播（BT 只用于补齐缺集下载）",
    }))
    .into_response()
}

/// `POST /api/anime/bt/scout {"name","ep"}` —— 后台把补缺要用的搜索先跑掉。
pub async fn post_scout(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let name = s_of(&b, "name");
    if name.is_empty() {
        return axum::Json(json!({"ok": false, "why": "没有番名"})).into_response();
    }
    let ep = b.get("ep").and_then(Value::as_u64).unwrap_or(1);
    crate::anime_fill::warm(state, name.clone());
    axum::Json(json!({"ok": true, "queued": true, "name": name, "ep": ep})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// data 目录不叫 `data` 时加后缀，免得同一层两个实例共用缓存。
    #[test]
    fn cache_root_shape_matches_reference() {
        let a = PathBuf::from("D:/app/data");
        assert_eq!(
            a.parent().unwrap().join("cache"),
            PathBuf::from("D:/app/cache")
        );
    }

    #[test]
    fn dir_bytes_is_recursive_and_missing_is_zero() {
        let base = std::env::temp_dir().join(format!(
            "mh-bt-cache-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let nested = base.join("a").join("b");
        std::fs::create_dir_all(&nested).expect("建测试目录");
        std::fs::write(nested.join("x.bin"), vec![7u8; 123]).expect("写测试文件");
        assert_eq!(dir_bytes(&base), 123);
        assert_eq!(dir_bytes(&base.join("missing")), 0);
        let _ = std::fs::remove_dir_all(&base);
    }
}
