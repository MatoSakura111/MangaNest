//! BT 下载路由—— 6 条。
//!
//! 只做"把链接交给引擎 / 看进度 / 删任务"，不做 BT 引擎本身。
//! 协议在 `btdl.rs`，这里只管 HTTP 契约与**落点目录**逻辑。
//!
//! ⚠ 落点目录是这条链上最容易做错的一步（现版踩过）：
//! 选中「动画库根」时要自动建 `<番名>` 子目录，并且 `flat=true` 让引擎
//! **别**再套一层种子名目录 —— 文件必须直接躺在番目录里，下次扫描才归得到这部。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::btdl;
use crate::state::AppState;

fn s_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn parse_object(body: &Bytes) -> Result<Map<String, Value>, Response> {
    if body.is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(m)) => Ok(m),
        _ => Err((
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(json!({"ok": false, "error": "请求体必须是 JSON 对象"})),
        )
            .into_response()),
    }
}

fn q1(q: &std::collections::HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

/// 已有番目录：`归一化路径 -> 实际路径`。
///
/// 用动画索引里"文件的父目录"反推 —— 不必再扫盘。
fn series_dirs(data_dir: &Path) -> Vec<(String, String)> {
    let idx = mh_core::anime::load_index(&data_dir.join("anime_index.json"));
    let mut out: Vec<(String, String)> = Vec::new();
    for f in &idx.files {
        let Some(parent) = Path::new(&f.path).parent() else {
            continue;
        };
        let actual = parent.to_string_lossy().to_string();
        let key = norm_case(&actual);
        if !out.iter().any(|(k, _)| *k == key) {
            out.push((key, actual));
        }
    }
    out
}

fn norm_case(p: &str) -> String {
    std::path::absolute(p)
        .map(|b| b.to_string_lossy().replace('/', "\\").to_lowercase())
        .unwrap_or_else(|_| p.replace('/', "\\").to_lowercase())
}

/// 下载落点判定。返回 `(目录, flat)`。
///
/// - 选中的已经是某个**番目录**（或它下面）→ 原样用，`flat=true`
/// - 选中的是**动画库根**（上一层）且有番名 → 自动建 `<番名>` 子目录，`flat=true`
/// - 没有番名 → 用它自己，`flat=false`（让引擎自己套种子名目录）
///
/// `flat=true` 的意思是"别让引擎再套一层"：文件必须直接躺在番目录里，
/// 下一次扫描才归得到这一部（现版原话）。
pub fn save_target(data_dir: &Path, save: &str, series: &str) -> (String, bool) {
    let raw = save.trim();
    if raw.is_empty() {
        return (String::new(), false);
    }
    let abs = std::path::absolute(raw)
        .map(|b| b.to_string_lossy().to_string())
        .unwrap_or_else(|_| raw.to_string());
    let low = norm_case(&abs);
    if series.trim().is_empty() {
        return (abs, false);
    }
    let dirs = series_dirs(data_dir);
    // 已经是某个番目录 / 在它下面 → 尊重用户的选择
    for (kd, actual) in &dirs {
        if low == *kd {
            return (actual.clone(), true);
        }
        if low.starts_with(&format!("{kd}\\")) {
            return (abs, true);
        }
    }
    let name = mh_core::anime::safe_folder(series);
    if name.is_empty() {
        return (abs, false);
    }
    // 同一层已有同名番目录（常见是 `番名 [bgm-554779]`）→ 复用，不再建第二个
    for (_kd, actual) in &dirs {
        let parent = Path::new(actual)
            .parent()
            .map(|p| norm_case(&p.to_string_lossy()))
            .unwrap_or_default();
        let base = Path::new(actual)
            .file_name()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_default();
        if parent == low && mh_core::anime::name_key(&base) == mh_core::anime::name_key(&name) {
            return (actual.clone(), true);
        }
    }
    let dest = PathBuf::from(&abs).join(&name);
    match std::fs::create_dir_all(&dest) {
        Ok(()) => (dest.to_string_lossy().to_string(), true),
        // 建不出来（权限/盘符没了）→ 退回原目录，别硬报错
        Err(_) => (abs, false),
    }
}

// ---------------------------------------------------------------- 路由

/// `GET /api/anime/qbt` —— BT 引擎在不在。
pub async fn get_qbt(State(st): State<Arc<AppState>>) -> Response {
    axum::Json(btdl::status(&st).await).into_response()
}

/// `POST /api/anime/qbt/start` —— 显式启动引擎并回状态（前端契约不变）。
pub async fn post_qbt_start(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let _b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let now = btdl::start(&st).await;
    if now.get("running").and_then(Value::as_bool).unwrap_or(false) {
        axum::Json(json!({"ok": true, "already": true, "status": now})).into_response()
    } else {
        axum::Json(json!({
            "ok": false,
            "error": now.get("error").cloned().unwrap_or(json!("BT 引擎起不来")),
            "status": now,
        }))
        .into_response()
    }
}

/// http(s) 直链：先自己带 UA/Referer 下种子字节，再交给引擎。
///
/// mikan 的 `.torrent` 直链会挡外部下载器（librqbit 自己去拉会被拒）；
/// 下不下来再让引擎自己试，别的站可能只认它自己的拉法。
async fn add_one(
    st: &AppState,
    link: &str,
    target: &str,
    select: Option<Vec<usize>>,
) -> Value {
    if link.starts_with("http://") || link.starts_with("https://") {
        if let Some(bytes) = btdl::fetch_torrent(st, link).await {
            return btdl::add_bytes(st, bytes, target, select).await;
        }
    }
    btdl::add_link(st, link, target, select).await
}

/// `POST /api/anime/dl` —— 一键下载到本地。
///
/// 落点**只有一个**：`animeRoot`（空 = 安装目录\download）。`savepath` 只是
/// 前后端过渡期的兼容字段，给了也不用 —— 第二套落点是"下到 A、扫描看 B"的根源。
/// `series` 给了就按番名自动建子目录。
pub async fn post_dl(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let cfg = st.config();
    let save = mh_core::anime::anime_root(&cfg, &st.data_dir);

    let links: Vec<String> = b
        .get("links")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|v| s_of(Some(v)))
                .filter(|x| !x.is_empty())
                .collect()
        })
        .unwrap_or_default();
    if links.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没有链接"})).into_response();
    }

    let series = s_of(b.get("series"));
    let (target, flat) = save_target(&st.data_dir, &save, &series);
    // 选集：前端给的是种子内文件下标（peek 的 index）。librqbit 直接收这个，
    // 空数组要变成 None —— 否则引擎一个文件都不下。
    let select: Option<Vec<usize>> = b
        .get("select")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_u64)
                .map(|x| x as usize)
                .collect()
        })
        .filter(|v: &Vec<usize>| !v.is_empty());

    let mut added = 0u32;
    let mut hashes: Vec<String> = Vec::new();
    let mut first_err = String::new();
    for link in &links {
        let r = add_one(&st, link, &target, select.clone()).await;
        if r.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            added += 1;
            if let Some(h) = r.get("hash").and_then(Value::as_str) {
                if !h.is_empty() {
                    hashes.push(h.to_string());
                }
            }
        } else if first_err.is_empty() {
            first_err = r
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("BT 引擎没接住这个种子")
                .to_string();
        }
    }
    let first_hash = hashes.first().cloned().unwrap_or_default();
    let out = json!({
        "ok": added > 0,
        "added": added,
        "hashes": hashes,
        "hash": first_hash,
        "dir": target,
        "autoFolder": flat,
        "engine": "librqbit",
        // librqbit 没有 qB 的 sequentialDownload；这里不假装有这个开关
        "streaming": false,
        "error": if added > 0 { Value::Null } else { json!(first_err) },
    });
    axum::Json(out).into_response()
}

/// `GET /api/anime/dl/list` —— 我们这个标签下的任务（进度 / 速度 / 状态）。
pub async fn get_dl_list(
    State(st): State<Arc<AppState>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let limit = q1(&q, "limit")
        .trim()
        .parse::<usize>()
        .ok()
        .unwrap_or(40)
        .clamp(1, 200);
    // 低开销节流对账（~9s 一次）：把「本地已完整却还挂着一直显示下载中」的冗余任务清掉，
    // 返回前就清理，前端下次拿到的 items 不再含已清理任务。引擎没起/冷却中自动跳过。
    btdl::maybe_reconcile(&st).await;
    axum::Json(btdl::tasks(&st, limit).await).into_response()
}

/// `POST /api/anime/task/remove {"hash","files"}` —— 队列里删一个任务。
pub async fn post_task_remove(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let files = b.get("files").and_then(Value::as_bool).unwrap_or(false);
    axum::Json(btdl::remove(&st, &s_of(b.get("hash")), files).await).into_response()
}

/// `POST /api/anime/task/pause {"hash","paused"}` —— 暂停 / 继续一个 BT 任务。
pub async fn post_task_pause(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    let paused = b.get("paused").and_then(Value::as_bool).unwrap_or(true);
    axum::Json(btdl::set_paused(&st, &s_of(b.get("hash")), paused).await).into_response()
}

/// `POST /api/anime/torrent/peek {"url"}` —— 预下载 .torrent 并列出视频文件。
pub async fn post_torrent_peek(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = match parse_object(&body) {
        Ok(m) => m,
        Err(r) => return r,
    };
    axum::Json(btdl::peek(&st, &s_of(b.get("url"))).await).into_response()
}

/// `POST /api/anime/torrent/forget` —— 离开搜索页丢掉种子。
pub async fn post_torrent_forget() -> Response {
    axum::Json(json!({"ok": true})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-qbtapi-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn seed_index(data: &Path, files: &[(&str, &str)]) {
        let rows: Vec<mh_core::anime::AnimeFile> = files
            .iter()
            .map(|(p, n)| mh_core::anime::AnimeFile {
                path: p.to_string(),
                name: n.to_string(),
                size: 1,
                mtime: 0,
                tag: String::new(),
                series: String::new(),
            })
            .collect();
        mh_core::anime::save_index(&data.join("anime_index.json"), &rows).unwrap();
    }

    /// 没有番名 → 原样用它，flat=false（让引擎自己套种子名目录）。
    #[test]
    fn save_target_without_series() {
        let data = tmp("noseries");
        let lib = data.join("AnimeLib");
        std::fs::create_dir_all(&lib).unwrap();
        let (dir, flat) = save_target(&data, &lib.to_string_lossy(), "");
        assert_eq!(flat, false);
        assert!(dir.ends_with("AnimeLib"));
        // 空 savepath → 空，不当成当前目录
        let (d2, f2) = save_target(&data, "  ", "某番");
        assert_eq!(d2, "");
        assert_eq!(f2, false);
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 选中动画库根 + 有番名 → **自动建 `<番名>` 子目录**，flat=true。
    #[test]
    fn save_target_creates_series_folder() {
        let data = tmp("create");
        let lib = data.join("AnimeLib");
        std::fs::create_dir_all(&lib).unwrap();
        let (dir, flat) = save_target(&data, &lib.to_string_lossy(), "葬送的芙莉莲");
        assert_eq!(flat, true, "自动建的番目录要 flat，否则文件会套两层");
        assert!(Path::new(&dir).is_dir(), "目录要真的建出来：{dir}");
        assert!(dir.ends_with("葬送的芙莉莲"), "{dir}");
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 选中的已经是番目录 → 原样用它（尊重用户），不建第二个。
    #[test]
    fn save_target_respects_existing_series_dir() {
        let data = tmp("existing");
        let series_dir = data.join("AnimeLib").join("某番 [bgm-1]");
        std::fs::create_dir_all(&series_dir).unwrap();
        let f = series_dir.join("01.mkv");
        std::fs::write(&f, b"v").unwrap();
        seed_index(&data, &[(f.to_string_lossy().as_ref(), "01.mkv")]);

        let (dir, flat) = save_target(&data, &series_dir.to_string_lossy(), "某番");
        assert_eq!(flat, true);
        assert_eq!(norm_case(&dir), norm_case(&series_dir.to_string_lossy()));
        let _ = std::fs::remove_dir_all(&data);
    }

    /// 同一层已有同名番目录（`番名 [bgm-xxx]`）→ 复用，不建第二个。
    #[test]
    fn save_target_reuses_same_name_folder() {
        let data = tmp("reuse");
        let lib = data.join("AnimeLib");
        let existing = lib.join("某番 [bgm-554779]");
        std::fs::create_dir_all(&existing).unwrap();
        let f = existing.join("01.mkv");
        std::fs::write(&f, b"v").unwrap();
        seed_index(&data, &[(f.to_string_lossy().as_ref(), "01.mkv")]);

        let (dir, flat) = save_target(&data, &lib.to_string_lossy(), "某番");
        assert_eq!(flat, true);
        assert_eq!(
            norm_case(&dir),
            norm_case(&existing.to_string_lossy()),
            "应复用已有的 `番名 [bgm-xxx]`，不该再建一个纯番名目录"
        );
        assert!(!lib.join("某番").exists(), "不该建第二个目录");
        let _ = std::fs::remove_dir_all(&data);
    }
}
