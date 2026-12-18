//! `/api/anime/*` —— 动画库的读、扫描与开播。
//!
//! 这四条是动画页的主干（P4a）：
//! `list`（只读索引）、`scan`（后台扫盘）、`player`（只读探测）、`open`（起播放器）。
//!
//! ⚠ `POST /api/anime/open` 收绝对路径 —— 不校验就是"任意文件执行"的口子。
//! 校验在 `mh_core::anime_player::open_ep`：只认固定磁盘上的视频扩展名。

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::btdl;
use crate::state::AppState;

use mh_core::store::s;

/// 下载任务的落点是不是这部番的目录（大小写、斜杠不敏感）。
fn task_under_series(task: &Value, dir: &str) -> bool {
    let p = task.get("path").and_then(Value::as_str).unwrap_or("");
    if dir.trim().is_empty() || p.trim().is_empty() {
        return false;
    }
    let k = dir.replace('/', "\\").to_lowercase();
    let q = p.replace('/', "\\").to_lowercase();
    q == k || q.starts_with(&format!("{k}\\"))
}

/// 未完成的任务？完成的任务不该再挂成「下载中」。
fn task_running(t: &Value) -> bool {
    t.get("done").and_then(Value::as_bool) != Some(true)
}

/// `GET /api/anime/list` —— 动画库现状（含扫描进度）。只读索引，不扫盘。
///
/// 顺手把封面预热挂在这次请求上（内部有 60 秒节流、一次只跑一部）：
/// 用户接下来看的那几秒，正好把封面抓进缓存。
pub async fn get_list(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config();
    let anime = Arc::clone(&state.anime);
    let data_dir = state.data_dir.clone();
    let cfg2 = cfg.clone();
    let mut payload = tokio::task::spawn_blocking(move || anime.list_payload(&cfg2, &data_dir))
        .await
        .unwrap_or_else(|_| json!({"series": []}));
    if let Some(o) = payload.as_object_mut() {
        o.insert("cover".into(), state.covers.warm_state());
    }

    /* 下载中的番要能在卡片上显示进度（前端 `pendOf(s)` 读 `s.pending`）。
       以前后端 `pending` 恒 0，下载中的番在动画页里像不存在。
       ⚠ 引擎没启动过就跳过：看列表不该顺手把 DHT 拉起来。 */
    if btdl::started() {
        let doc = btdl::tasks(&state, 500).await;
        let items = doc
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let running = items.iter().filter(|t| task_running(t)).count();
        if let Some(o) = payload.as_object_mut() {
            o.insert("pending".into(), json!(running));
            if let Some(arr) = o.get_mut("series").and_then(Value::as_array_mut) {
                for s in arr {
                    let dir = s.get("dir").and_then(Value::as_str).unwrap_or("");
                    let hit = items
                        .iter()
                        .find(|t| task_running(t) && task_under_series(t, dir));
                    if let (Some(t), Some(so)) = (hit, s.as_object_mut()) {
                        so.insert("pending".into(), t.clone());
                    }
                }
            }
        }
    }

    /* BGM 评分：列表只读**本地缓存**（同步、零出网），缺的交给后台一部部补。
       补的过程中 `scores.pending > 0`，前端据此隔两秒重拉一次列表，
       角标自己长出来 —— 和封面预热同一套思路，见 anime_scores.rs。 */
    if let Some(arr) = payload.get_mut("series").and_then(Value::as_array_mut) {
        let wd_series = crate::webdav::scan_anime_series(&cfg, false).await;
        arr.extend(wd_series);
        crate::onsrc_pick::attach_cached_meta(&state, arr);
        state.scores.attach(&state.data_dir, arr);
    }

    let series = payload
        .get("series")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    state.scores.warm(&state, &series);
    if let Some(o) = payload.as_object_mut() {
        o.insert("scores".into(), state.scores.state_json());
    }
    state.covers.warm(&state, &series);
    /* 打开动画库页：最近 12 张在线卡进卡片预备队列（内部有 fresh 跳过与单 worker 限速）。 */
    crate::onsrc_pick::enqueue_recent(&state, 12);
    axum::Json(payload).into_response()
}

/// `GET /api/anime/resume` —— 左栏「继续观看」。
pub async fn get_resume(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config();
    axum::Json(state.anime.resume_items(&cfg, &state.data_dir, 10)).into_response()
}

/// `GET /api/anime/frame?path=...&t=...` —— 进度条悬停预览帧（仅限本地动画库内视频）。
pub async fn get_frame(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = q.get("path").cloned().unwrap_or_default();
    let t = q
        .get("t")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0);
    if path.trim().is_empty()
        || !crate::media_stream::is_allowed_anime_file(&state, std::path::Path::new(&path))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(md) = std::fs::metadata(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mtime = md
        .modified()
        .ok()
        .and_then(|x| x.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let qsec = (t.round() as u64).min(86400);
    let mut h = Sha256::new();
    h.update(format!("{}|{}|{}|{}", mh_core::anime::norm_key(&path), mtime, md.len(), qsec).as_bytes());
    let hex = format!("{:x}", h.finalize());
    let out = state
        .data_dir
        .join("cache")
        .join("vthumbs")
        .join(format!("{}.jpg", &hex[..24]));
    if !out.is_file() {
        let host = state.host.clone();
        let p_arg = path.clone();
        let o_arg = out.to_string_lossy().to_string();
        let res = tokio::task::spawn_blocking(move || {
            host.call("mh_player_thumb", &[json!(p_arg), json!(qsec as f64), json!(o_arg)])
        })
        .await;
        if !matches!(res, Ok(Ok(_))) || !out.is_file() {
            return StatusCode::NOT_FOUND.into_response();
        }
    }
    let Ok(bytes) = tokio::fs::read(&out).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut resp = Response::new(Body::from(bytes));
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=86400"),
    );
    resp
}

/// `POST /api/anime/progress` —— 保存本地/在线动画观看进度（位置、时长、是否看完）。
pub async fn post_progress(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let flush = body.get("flushSync").and_then(Value::as_bool).unwrap_or(false)
        || body.get("done").and_then(Value::as_bool).unwrap_or(false);
    let out = crate::anime_service::save_watch_progress(&state.data_dir, &body);
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        state.sync.mark_dirty(flush);
    }
    axum::Json(out).into_response()
}

/// `POST /api/anime/progress/manage` —— 手动管理继续观看进度（自定义集数/全看/置顶/移出/重置）。
pub async fn post_progress_manage(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let cfg = state.config();
    let out = state.anime.manage_watch_progress(&cfg, &state.data_dir, &body);
    if out.get("ok").and_then(Value::as_bool) == Some(true) {
        state.sync.mark_dirty(true);
    }
    axum::Json(out).into_response()
}

/// `POST /api/anime/scan  {roots?, why?}` —— 起一次后台扫描。
pub async fn post_scan(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let roots: Option<Vec<String>> = body.get("roots").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect()
    });
    let why = {
        let w = s(body.get("why"));
        if w.is_empty() { "接口".to_string() } else { w.chars().take(60).collect() }
    };
    let progress = state.anime.start_scan(
        state.config(),
        state.data_dir.clone(),
        roots,
        &why,
    );
    axum::Json(json!({"ok": true, "progress": progress})).into_response()
}

/// `GET /api/anime/player` —— 本机播放器探测结果（只读，不启动任何进程）。
pub async fn get_player(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config();
    axum::Json(json!(mh_core::anime_player::probe_player(&cfg))).into_response()
}

/// 播放器标题：给人看的是 `番名 · 第 8 话`，不是 `[ANi] … [1080P][Baha][WEB-DL]`。
///
/// 目录名带 `[bgm-554779]` 时剥掉；`Season 01` / `S01` 这类子目录往上找一层，
/// 否则标题会变成「Season 01」。集数识别走 `anime::episode_of`（与列表同一套）。
pub(crate) fn display_title(path: &str) -> String {
    let p = std::path::Path::new(path);
    let stem = p
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut dir = p.parent();
    let mut series = dir
        .and_then(|d| d.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    if is_season_dir(&series) {
        dir = dir.and_then(|d| d.parent());
        series = dir
            .and_then(|d| d.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
    }
    series = strip_bgm_tag(&series).trim().to_string();
    if series.is_empty() || series == "." {
        return if stem.is_empty() { path.to_string() } else { stem };
    }
    match mh_core::anime::episode_of(&stem) {
        (s, e) if e > 0 && s > 0 => format!("{series} · S{s:02}E{e:02}"),
        (_, e) if e > 0 => format!("{series} · 第 {e} 话"),
        _ => format!("{series} · {stem}"),
    }
}

use mh_core::anime::is_season_dir;

/// 去掉目录名尾部的 `[bgm-12345]`（只认这一个标记，别把番名里的括号吃掉）。
pub(crate) fn strip_bgm_tag(name: &str) -> String {
    let t = name.trim_end();
    if let Some(i) = t.rfind('[') {
        let tag = &t[i + 1..t.len().saturating_sub(1)];
        if t.ends_with(']') && tag.to_lowercase().starts_with("bgm-") {
            return t[..i].trim_end().to_string();
        }
    }
    t.to_string()
}

/// `POST /api/anime/open  {path}` —— 交给播放器，并记下"看过这一集"。
///
/// 2026-11-23 改口径：**内嵌失败就报错，不再静默回落外置播放器**。
/// 旧行为（IPC 超时 → 偷偷起 mpv.exe）会多一个任务栏窗口、控制条还失联，
/// 用户根本不知道发生了什么。唯一例外是没有桌面宿主（NullHost，例如单独跑
/// mh-server / 测试）——那种环境没有内嵌能力，才走外部播放器。
pub async fn post_open(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let path = s(body.get("path"));
    let start = body
        .get("start")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(0.0);
    let cfg = state.config();
    tracing::debug!(path = %path, "anime open 请求");
    if path.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没给文件路径"})).into_response();
    }

    let title = display_title(&path);

    // WebDAV 远程动画：经本机 /api/webdav/stream（带 Range + Basic Auth 透传）交给内置 libmpv 流畅直播。
    if crate::webdav::is_webdav_path(&path) {
        let port = state.port.load(std::sync::atomic::Ordering::Relaxed);
        let enc = percent_encoding::utf8_percent_encode(&path, percent_encoding::NON_ALPHANUMERIC);
        let stream_url = if port > 0 {
            format!("http://127.0.0.1:{port}/api/webdav/stream?p={enc}")
        } else {
            format!("/api/webdav/stream?p={enc}")
        };
        return match state.host.kind() {
            crate::host::HostKind::Desktop => {
                let host = state.host.clone();
                let req = json!({"path": stream_url, "title": title, "kind": "url", "start": start});
                match tokio::task::spawn_blocking(move || host.call("mh_player_open", &[req])).await {
                    Ok(Ok(v)) if v.get("ok").and_then(Value::as_bool) == Some(true) => {
                        crate::anime_service::mark_seen(&state.data_dir, &path);
                        axum::Json(v).into_response()
                    }
                    Ok(Err(e)) => crate::json_fail(format!("内置播放器启动失败：{e}")),
                    Ok(Ok(v)) => crate::json_fail(
                        v.get("error").and_then(Value::as_str).unwrap_or("内置播放器没有返回成功"),
                    ),
                    Err(e) => crate::json_fail(format!("内置播放器线程失败：{e}")),
                }
            }
            _ => axum::Json(json!({"ok": true, "web": true, "url": stream_url, "name": title}))
                .into_response(),
        };
    }

    match state.host.kind() {
        // 网页版：先校验路径在动画库扫描根内且文件存在，再记历史并返回直出流地址。
        crate::host::HostKind::Web => {
            if !crate::media_stream::is_allowed_anime_file(&state, std::path::Path::new(&path)) {
                return crate::json_fail("文件不存在或不在动画库范围内");
            }
            let full = std::path::absolute(&path)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| path.clone());
            crate::anime_service::mark_seen(&state.data_dir, &full);
            let url = format!(
                "/api/anime/stream?path={}",
                percent_encoding::utf8_percent_encode(&path, percent_encoding::NON_ALPHANUMERIC)
            );
            axum::Json(json!({"ok": true, "web": true, "url": url, "name": title}))
                .into_response()
        }
        // 无窗口宿主（排障 / 单测）：外部播放器是唯一路径。
        crate::host::HostKind::Headless => {
            let plugins = crate::anime_plugins::dir(&state);
            let got = mh_core::anime_player::open_ep(&path, &cfg, Some(plugins.as_path()));
            if got.get("ok").and_then(Value::as_bool) == Some(true) {
                let full = std::path::absolute(&path)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|_| path.clone());
                crate::anime_service::mark_seen(&state.data_dir, &full);
            }
            axum::Json(got).into_response()
        }
        crate::host::HostKind::Desktop => {
            if !crate::media_stream::is_allowed_anime_file(&state, std::path::Path::new(&path)) {
                return crate::json_fail("文件不存在或不在动画库范围内");
            }
            let host = state.host.clone();
            let req = json!({"path": path, "title": title, "kind": "file", "start": start});
            let embedded =
                tokio::task::spawn_blocking(move || host.call("mh_player_open", &[req])).await;
            match embedded {
                Ok(Ok(v)) if v.get("ok").and_then(Value::as_bool) == Some(true) => {
                    let full = std::path::absolute(&path)
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_else(|_| path.clone());
                    crate::anime_service::mark_seen(&state.data_dir, &full);
                    axum::Json(v).into_response()
                }
                Ok(Err(e)) => crate::json_fail(format!("内置播放器启动失败：{e}")),
                Ok(Ok(v)) => crate::json_fail(
                    v.get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("内置播放器没有返回成功"),
                ),
                Err(e) => crate::json_fail(format!("内置播放器线程失败：{e}")),
            }
        }
    }
}
