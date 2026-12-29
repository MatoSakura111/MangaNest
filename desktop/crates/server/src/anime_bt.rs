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

/// BT 缓存根：与 `btdl` **实际写入**用的是同一个来源（`<data>/bt`，见
/// `btdl::engine` 里的 `state.data_dir.join("bt")`）。统计与清理都走这里，
/// 绝不在两处各拼各的路径 —— 否则页面统计去看一个不存在的目录，永远显示 0，
/// 而真实分片/临时媒体躺在 `data/bt` 里没人数。
pub(crate) fn bt_cache_root(state: &AppState) -> PathBuf {
    state.data_dir.join("bt")
}

/// 种子分片：BT 根目录下的 `.torrent` / `.bitv` 元数据文件。
fn is_seed_fragment(p: &Path) -> bool {
    p.is_file()
        && p.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("torrent") || s.eq_ignore_ascii_case("bitv"))
            .unwrap_or(false)
}

/// BT 缓存里**可安全清理**的条目：`downloads/`（临时媒体）+ 根目录的种子分片。
/// **不含** `session.json`（会话续传态）与 `dht/`（路由表），更不含动画库正片
/// `animeRoot/download/` —— 清理绝不碰用户动画库，这是安全红线。
pub(crate) fn bt_cache_paths(state: &AppState) -> Vec<PathBuf> {
    let root = bt_cache_root(state);
    let mut paths = vec![root.join("downloads")];
    let mut frags: Vec<PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            let p = e.path();
            if is_seed_fragment(&p) {
                frags.push(p);
            }
        }
    }
    frags.sort();
    paths.extend(frags);
    paths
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
    let root = bt_cache_root(&state);
    // 临时媒体（downloads/）+ 根目录种子分片（.torrent/.bitv），与清理白名单同一口径。
    let media = dir_bytes(&root.join("downloads"));
    let mut frags = 0u64;
    for p in bt_cache_paths(&state) {
        if p.is_file() {
            frags = frags.saturating_add(std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0));
        }
    }
    let total = media.saturating_add(frags);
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
        "totalBytes": total,
        "bytes": media,
        "streamBytes": frags,
        "totalLogicalBytes": total,
        "limitGB": limit,
        "tasks": tasks,
        "dir": root.join("downloads").to_string_lossy(),
        "note": "统计 data/bt 里的种子分片与已下临时媒体；补缺集下载完成后移入动画库、不在缓存里，清空不影响下载任务与动画库",
    }))
    .into_response()
}

/// `POST /api/anime/bt/cache/clear` —— 清空 BT 缓存（只动缓存目录，不碰动画库）。
pub async fn post_cache_clear(State(state): State<Arc<AppState>>) -> Response {
    let root = bt_cache_root(&state);
    let mut freed = 0u64;
    let mut removed = 0u32;
    let mut errors: Vec<String> = Vec::new();
    for p in bt_cache_paths(&state) {
        // 守卫：只清 bt 缓存根（<data>/bt）下的东西，绝不动动画库正片。
        if !p.starts_with(&root) {
            errors.push(format!("{}：不在缓存根内", p.to_string_lossy()));
            continue;
        }
        let size = if p.is_file() {
            std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0)
        } else if p.is_dir() {
            dir_bytes(&p)
        } else {
            continue; // 不存在，跳过
        };
        let res = if p.is_dir() {
            std::fs::remove_dir_all(&p)
        } else {
            std::fs::remove_file(&p)
        };
        match res {
            Ok(()) => {
                freed = freed.saturating_add(size);
                removed += 1;
            }
            Err(e) => errors.push(format!("{}：{e}", p.to_string_lossy())),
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

    /// 只把 `.torrent` / `.bitv` 当种子分片；session.json / dht / 媒体都不算。
    #[test]
    fn seed_fragment_matches_only_torrent_and_bitv() {
        let base = std::env::temp_dir().join(format!("mh-bt-frag-{}", std::process::id()));
        std::fs::create_dir_all(&base).expect("建目录");
        for name in ["a.torrent", "b.BITV", "c.json", "d.mkv"] {
            std::fs::write(base.join(name), b"x").expect("写文件");
        }
        assert!(is_seed_fragment(&base.join("a.torrent")));
        assert!(is_seed_fragment(&base.join("b.BITV")));
        assert!(!is_seed_fragment(&base.join("c.json")));
        assert!(!is_seed_fragment(&base.join("d.mkv")));
        assert!(
            !is_seed_fragment(&base.join("missing.torrent")),
            "不存在的文件不算"
        );
        let _ = std::fs::remove_dir_all(&base);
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
