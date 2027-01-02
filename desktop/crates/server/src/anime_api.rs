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
    let k = dir.replace('/', "\\").trim_end_matches('\\').to_lowercase();
    let q = p.replace('/', "\\").to_lowercase();
    !k.is_empty() && (q == k || q.starts_with(&format!("{k}\\")))
}

/// 未完成的任务？完成 / 失败 / 暂停 / 已停的任务不该再挂成「下载中」。
///
/// - `done == Some(true)` → false（终态）；
/// - `state` 为 `error` / `paused` / `stopped`（大小写不敏感）→ false；
///   其余（live / initializing / 缺省）按 `done` 判定。
fn task_running(t: &Value) -> bool {
    if t.get("done").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let state = t.get("state").and_then(Value::as_str).unwrap_or("");
    let s = state.trim().to_ascii_lowercase();
    !matches!(s.as_str(), "error" | "paused" | "stopped" | "seeding" | "seeding_done")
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
        // bgmSid 到这里才挂上（按番名查本地评分缓存），所以按 ID 去重/合并必须放在其后：
        // 同 bgmSid 的本地卡+在线卡并成一张（本地优先，保留 eps），纯在线重复卡也各并一张。
        crate::anime_service::merge_series_by_bgm(arr);
    }

    let series = payload
        .get("series")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    state.scores.warm(&state, &series);
    /* 后台批量预热 Bangumi 集数（剧集表落盘），同刻单 worker，内部立即 spawn 不阻塞本请求。 */
    crate::anime_aired::kick_bgm_eps_warm(&state).await;
    if let Some(o) = payload.as_object_mut() {
        o.insert("scores".into(), state.scores.state_json());
    }
    state.covers.warm(&state, &series);
    /* 打开动画库页：最近 12 张在线卡进卡片预备队列（内部有 fresh 跳过与单 worker 限速）。 */
    crate::onsrc_pick::enqueue_recent(&state, 12);
    axum::Json(payload).into_response()
}

/// `GET /api/anime/resume` —— 左栏「继续观看」（最多 50 部）。
pub async fn get_resume(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config();
    axum::Json(state.anime.resume_items(&cfg, &state.data_dir, 50)).into_response()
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
///
/// 同步 fs + per-store 锁在 `spawn_blocking` 内执行：不占 tokio worker、锁不跨 `.await`。
pub async fn post_progress(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let flush = body.get("flushSync").and_then(Value::as_bool).unwrap_or(false)
        || body.get("done").and_then(Value::as_bool).unwrap_or(false);
    let data_dir = state.data_dir.clone();
    let out = tokio::task::spawn_blocking(move || {
        crate::anime_service::save_watch_progress(&data_dir, &body)
    })
    .await
    .unwrap_or_else(|e| json!({"ok": false, "error": format!("保存进度线程失败: {e}")}));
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
    let anime = Arc::clone(&state.anime);
    let data_dir = state.data_dir.clone();
    let out = tokio::task::spawn_blocking(move || {
        anime.manage_watch_progress(&cfg, &data_dir, &body)
    })
    .await
    .unwrap_or_else(|e| json!({"ok": false, "error": format!("管理进度线程失败: {e}")}));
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
    if !t.ends_with(']') {
        return t.to_string();
    }
    if let Some(i) = t.rfind('[') {
        let tag = &t[i + 1..t.len().saturating_sub(1)];
        if tag.to_lowercase().starts_with("bgm-") {
            return t[..i].trim_end().to_string();
        }
    }
    t.to_string()
}

/// 只有内嵌播放器真正打开才允许标记已看（PL-08：外置 `embedded:false/progressSupported:false` 不计进度）。
fn open_marks_seen(got: &Value) -> bool {
    got.get("ok").and_then(Value::as_bool) == Some(true)
        && got.get("embedded").and_then(Value::as_bool) == Some(true)
        && got.get("progressSupported").and_then(Value::as_bool) != Some(false)
}

/// 桌面宿主打开：在请求到达时登记服务端序号与宿主关闭代次，blocking 线程内调用前后各校验一次。
async fn host_player_open(
    host: Arc<dyn crate::host::HostOps>,
    mut req: Value,
) -> Result<crate::host::HostResult, String> {
    let (seq, close_epoch) = crate::onsrc_player::begin_open_guard(&host);
    crate::onsrc_player::attach_close_epoch(&mut req, close_epoch);
    let host2 = host.clone();
    tokio::task::spawn_blocking(move || -> crate::host::HostResult {
        if !crate::onsrc_player::open_still_valid(&host2, seq, close_epoch) {
            return Ok(crate::onsrc_player::open_cancelled_result(
                "已取消：播放器已关闭或被更新的打开请求取代",
            ));
        }
        let res = host2.call("mh_player_open", &[req]);
        if !crate::onsrc_player::open_still_valid(&host2, seq, close_epoch) {
            return Ok(crate::onsrc_player::open_cancelled_result(
                "已取消：播放器已关闭或被更新的打开请求取代",
            ));
        }
        res
    })
    .await
    .map_err(|e| e.to_string())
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
                match host_player_open(host, req).await {
                    Ok(Ok(v)) if v.get("ok").and_then(Value::as_bool) == Some(true) => {
                        crate::anime_service::mark_seen(&state.data_dir, &path);
                        axum::Json(v).into_response()
                    }
                    Ok(Ok(v)) if v.get("cancelled").and_then(Value::as_bool) == Some(true) => {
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
            if open_marks_seen(&got) {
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
            let embedded = host_player_open(host, req).await;
            match embedded {
                Ok(Ok(v)) if v.get("ok").and_then(Value::as_bool) == Some(true) => {
                    let full = std::path::absolute(&path)
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_else(|_| path.clone());
                    crate::anime_service::mark_seen(&state.data_dir, &full);
                    axum::Json(v).into_response()
                }
                Ok(Ok(v)) if v.get("cancelled").and_then(Value::as_bool) == Some(true) => {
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

/// detail-bundle 短预算：实测依据——本地磁盘缓存命中一次 aired 请求约 0.8–6.7ms；
/// 外网冷抓一次（10s 内部超时预算内）本次实测约 1804ms。首屏不该等十几秒，
/// 故给约 1.8s（略高于冷网络实测上界），超时该分支回 `ok:false,timeout`。
const DETAIL_BUNDLE_BUDGET: std::time::Duration = std::time::Duration::from_millis(1800);

/// 解析 `sid` 查询参数：数字字符串 → u64，0 / 非法 / 空 → None。
fn parse_detail_sid(raw: &str) -> Option<u64> {
    raw.trim().parse::<u64>().ok().filter(|&s| s > 0)
}

/// 把 `timeout(JoinHandle)` 的二层结果收敛成统一 JSON 分支：成功取任务值，超时回 timeout。
fn settle_branch(r: Result<Result<Value, tokio::task::JoinError>, tokio::time::error::Elapsed>) -> Value {
    match r {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => json!({"ok": false, "error": format!("detail-bundle 任务失败: {e}")}),
        Err(_) => json!({"ok": false, "error": "timeout"}),
    }
}

/// `GET /api/anime/detail-bundle?q=&dir=&sid=` —— 动画详情首屏聚合。
///
/// `subject`（BGM 评分/简介/封面）与 `aired`（缺集）各自 spawn 成独立任务，用 `tokio::join!`
/// **并发**拉取；前端只等 `DETAIL_BUNDLE_BUDGET`，超时该分支回 `{"ok":false,"error":"timeout"}`，
/// 但 spawn 的后台任务**不会被 drop 取消**，会继续跑完把结果烘进磁盘缓存，前端下次重试即命中。
/// `onsrc` 只读本地已缓存的新鲜 prepare 结果（冷缓存给 null，绝不触网）。
pub async fn get_detail_bundle(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let name = q.get("q").cloned().unwrap_or_default();
    let dir = q.get("dir").cloned().unwrap_or_default();
    let sid = q.get("sid").and_then(|s| parse_detail_sid(s));

    let subject_h = tokio::spawn({
        let st = state.clone();
        let name = name.clone();
        async move { st.scores.subject(&st, &name, sid).await }
    });
    let aired_h = tokio::spawn({
        let st = state.clone();
        let name = name.clone();
        let dir = dir.clone();
        async move { crate::anime_aired::load_aired_json(&st, &name, &dir, sid).await }
    });
    let (sres, ares) = tokio::join!(
        tokio::time::timeout(DETAIL_BUNDLE_BUDGET, subject_h),
        tokio::time::timeout(DETAIL_BUNDLE_BUDGET, aired_h),
    );
    let subject = settle_branch(sres);
    let aired = settle_branch(ares);
    let sid_str = sid.map(|s| s.to_string()).unwrap_or_default();
    let onsrc = crate::onsrc_pick::cached_prepare_json(&state, &name, "", &sid_str);
    axum::Json(json!({
        "ok": true,
        "subject": subject,
        "aired": aired,
        "onsrc": onsrc,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{HostKind, HostOps, HostResult, NullHost};
    use std::path::PathBuf;
    use std::sync::Mutex;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "mh-animeapi-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("data")).unwrap();
            std::fs::create_dir_all(dir.join("home")).unwrap();
            Self(dir)
        }
        fn data(&self) -> PathBuf {
            self.0.join("data")
        }
        fn home(&self) -> PathBuf {
            self.0.join("home")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct FakeHost {
        kind: HostKind,
        reply: Mutex<HostResult>,
        calls: Mutex<Vec<(String, Vec<Value>)>>,
        close_epoch: std::sync::atomic::AtomicU64,
    }

    impl FakeHost {
        fn new(kind: HostKind, reply: HostResult) -> Arc<Self> {
            Arc::new(Self {
                kind,
                reply: Mutex::new(reply),
                calls: Mutex::new(Vec::new()),
                close_epoch: std::sync::atomic::AtomicU64::new(0),
            })
        }
        fn recorded(&self) -> Vec<(String, Vec<Value>)> {
            self.calls.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    impl HostOps for FakeHost {
        fn kind(&self) -> HostKind {
            self.kind
        }
        fn call(&self, method: &str, args: &[Value]) -> HostResult {
            if method == "mh_player_epoch" {
                let ce = self.close_epoch.load(std::sync::atomic::Ordering::SeqCst);
                return Ok(json!({"ok": true, "epoch": ce, "closeEpoch": ce}));
            }
            self.calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push((method.to_string(), args.to_vec()));
            self.reply.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    /// 模拟「请求到达后、进入宿主前就关闭」：第二次 epoch 查询起 closeEpoch 已变。
    struct ClosedBeforeOpenHost {
        queries: std::sync::atomic::AtomicU64,
        open_calls: Mutex<Vec<Value>>,
    }

    impl ClosedBeforeOpenHost {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                queries: std::sync::atomic::AtomicU64::new(0),
                open_calls: Mutex::new(Vec::new()),
            })
        }
    }

    impl HostOps for ClosedBeforeOpenHost {
        fn kind(&self) -> HostKind {
            HostKind::Desktop
        }
        fn call(&self, method: &str, args: &[Value]) -> HostResult {
            use std::sync::atomic::Ordering;
            match method {
                "mh_player_epoch" => {
                    let n = self.queries.fetch_add(1, Ordering::SeqCst);
                    let ce = if n == 0 { 0 } else { 1 };
                    Ok(json!({"ok": true, "epoch": ce, "closeEpoch": ce}))
                }
                "mh_player_open" => {
                    self.open_calls
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(args.first().cloned().unwrap_or(Value::Null));
                    Ok(json!({"ok": true}))
                }
                _ => Ok(json!({})),
            }
        }
    }

    fn make_state(tmp: &TempDir, cfg: Value, host: Arc<dyn HostOps>) -> Arc<AppState> {
        std::fs::write(
            tmp.data().join("config.json"),
            serde_json::to_vec(&cfg).unwrap(),
        )
        .unwrap();
        AppState::with_home(
            tmp.0.join("web"),
            tmp.data(),
            host,
            crate::cloud::Hub::real(),
            tmp.home(),
        )
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn task_under_series_matches_case_and_slash_insensitively() {
        let task_exact = json!({"path": "d:/Anime/Frieren"});
        assert!(task_under_series(&task_exact, r"D:\anime\frieren"));

        let task_nested = json!({"path": "D:/ANIME/Frieren/Season 01/ep01.mkv"});
        assert!(task_under_series(&task_nested, r"d:\anime\frieren"));
    }

    #[test]
    fn task_under_series_rejects_empty_and_sibling_prefix() {
        assert!(!task_under_series(&json!({"path": ""}), r"D:\anime\foo"));
        assert!(!task_under_series(&json!({}), r"D:\anime\foo"));
        assert!(!task_under_series(&json!({"path": r"D:\anime\foo"}), ""));
        assert!(!task_under_series(&json!({"path": r"D:\anime\foo"}), "   "));
        assert!(!task_under_series(
            &json!({"path": r"D:\anime\foo2\ep01.mkv"}),
            r"D:\anime\foo"
        ));
        assert!(task_under_series(
            &json!({"path": r"D:\anime\foo\ep01.mkv"}),
            r"D:\anime\foo\"
        ));
        assert!(task_under_series(
            &json!({"path": r"D:\anime\foo\ep01.mkv"}),
            "D:/anime/foo/"
        ));
        assert!(!task_under_series(&json!({"path": r"D:\anime\foo"}), "/"));
    }

    #[test]
    fn task_running_checks_done_flag() {
        assert!(!task_running(&json!({"done": true})));
        assert!(task_running(&json!({"done": false})));
        assert!(task_running(&json!({})));
        assert!(task_running(&json!({"done": "true"})));
        // 终态/已停不算 running（大小写不敏感）
        assert!(!task_running(&json!({"done": false, "state": "error"})));
        assert!(!task_running(&json!({"done": false, "state": "paused"})));
        assert!(!task_running(&json!({"done": false, "state": "stopped"})));
        assert!(!task_running(&json!({"done": false, "state": "SEEDING"})));
        assert!(!task_running(&json!({"done": false, "state": "seeding_done"})));
        // 正常下载中仍是 running
        assert!(task_running(&json!({"done": false, "state": "live"})));
        assert!(task_running(&json!({"done": false, "state": "initializing"})));
    }

    #[test]
    fn strip_bgm_tag_handles_valid_and_edge_cases() {
        assert_eq!(strip_bgm_tag("葬送的芙莉莲 [bgm-554779]"), "葬送的芙莉莲");
        assert_eq!(strip_bgm_tag("Frieren [BGM-123]   "), "Frieren");
        assert_eq!(strip_bgm_tag("某番 [1080p]"), "某番 [1080p]");
        assert_eq!(strip_bgm_tag("某番 [bgm-123] 特别篇"), "某番 [bgm-123] 特别篇");
        assert_eq!(strip_bgm_tag("Show [bgm-123] SP"), "Show [bgm-123] SP");
        assert_eq!(strip_bgm_tag("lone]"), "lone]");
        assert_eq!(strip_bgm_tag(""), "");
    }

    #[test]
    fn display_title_formats_episodes_seasons_and_fallbacks() {
        assert_eq!(
            display_title(r"D:\Anime\葬送的芙莉莲 [bgm-554779]\S01E08.mkv"),
            "葬送的芙莉莲 · S01E08"
        );
        assert_eq!(
            display_title(r"D:\Anime\Frieren [bgm-400602]\Season 01\08.mkv"),
            "Frieren · 第 8 话"
        );
        assert_eq!(
            display_title(r"D:\Anime\Frieren\S02\PV.mp4"),
            "Frieren · PV"
        );
        assert_eq!(display_title("only_stem.mkv"), "only_stem");
    }

    #[tokio::test]
    async fn get_frame_returns_404_for_empty_or_disallowed_path() {
        let tmp = TempDir::new("frame404");
        let root = tmp.0.join("anime");
        std::fs::create_dir_all(&root).unwrap();
        let outside = tmp.0.join("outside.mp4");
        std::fs::write(&outside, b"vid").unwrap();
        let state = make_state(
            &tmp,
            json!({"animeSources": [root.to_string_lossy()]}),
            Arc::new(NullHost),
        );

        let r1 = get_frame(State(state.clone()), Query(HashMap::new())).await;
        assert_eq!(r1.status(), StatusCode::NOT_FOUND);

        let mut q = HashMap::new();
        q.insert("path".into(), outside.to_string_lossy().to_string());
        let r2 = get_frame(State(state), Query(q)).await;
        assert_eq!(r2.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn get_frame_serves_cached_jpeg_for_allowed_file() {
        let tmp = TempDir::new("frameok");
        let root = tmp.0.join("anime");
        std::fs::create_dir_all(&root).unwrap();
        let vid = root.join("ep01.mp4");
        std::fs::write(&vid, b"fakevideo").unwrap();
        let md = std::fs::metadata(&vid).unwrap();
        let mtime = md
            .modified()
            .ok()
            .and_then(|x| x.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let p_str = vid.to_string_lossy().to_string();
        let mut h = Sha256::new();
        h.update(
            format!(
                "{}|{}|{}|{}",
                mh_core::anime::norm_key(&p_str),
                mtime,
                md.len(),
                12u64
            )
            .as_bytes(),
        );
        let hex = format!("{:x}", h.finalize());
        let thumb_dir = tmp.data().join("cache").join("vthumbs");
        std::fs::create_dir_all(&thumb_dir).unwrap();
        let fake_jpg = vec![0xFF, 0xD8, 0xFF, 0xD9];
        std::fs::write(thumb_dir.join(format!("{}.jpg", &hex[..24])), &fake_jpg).unwrap();

        let state = make_state(
            &tmp,
            json!({"animeSources": [root.to_string_lossy()]}),
            Arc::new(NullHost),
        );
        let mut q = HashMap::new();
        q.insert("path".into(), p_str);
        q.insert("t".into(), "11.6".into());
        let resp = get_frame(State(state), Query(q)).await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("image/jpeg")
        );
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("public, max-age=86400")
        );
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(bytes.as_ref(), fake_jpg.as_slice());
    }

    #[tokio::test]
    async fn post_open_rejects_empty_path() {
        let tmp = TempDir::new("openempty");
        let state = make_state(&tmp, json!({}), Arc::new(NullHost));
        let got = body_json(post_open(State(state), axum::Json(Map::new())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert!(got.get("error").and_then(Value::as_str).unwrap_or("").contains("文件路径"));
    }

    #[tokio::test]
    async fn post_open_webdav_returns_stream_url_with_and_without_port() {
        let tmp = TempDir::new("openwd");
        let wd_path = "webdav://nas/anime/Frieren/ep 01.mkv";

        let state = make_state(&tmp, json!({}), FakeHost::new(HostKind::Web, Ok(json!({}))));
        let mut body = Map::new();
        body.insert("path".into(), json!(wd_path));
        let got = body_json(post_open(State(state.clone()), axum::Json(body.clone())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)));
        assert_eq!(got.get("web"), Some(&json!(true)));
        let url = got.get("url").and_then(Value::as_str).unwrap_or("");
        assert!(url.starts_with("/api/webdav/stream?p="), "{url}");
        assert!(url.contains("%20"), "space must be percent-encoded: {url}");

        state.port.store(18765, std::sync::atomic::Ordering::Relaxed);
        let got2 = body_json(post_open(State(state), axum::Json(body)).await).await;
        let url2 = got2.get("url").and_then(Value::as_str).unwrap_or("");
        assert!(url2.starts_with("http://127.0.0.1:18765/api/webdav/stream?p="), "{url2}");
    }

    #[tokio::test]
    async fn post_open_desktop_skips_host_call_after_close() {
        let tmp = TempDir::new("openclosed");
        let root = tmp.0.join("anime");
        let series = root.join("Frieren");
        std::fs::create_dir_all(&series).unwrap();
        let vid = series.join("03.mkv");
        std::fs::write(&vid, b"v").unwrap();

        let host = ClosedBeforeOpenHost::new();
        let state = make_state(
            &tmp,
            json!({"animeSources": [root.to_string_lossy()]}),
            host.clone(),
        );
        let mut body = Map::new();
        body.insert("path".into(), json!(vid.to_string_lossy()));
        let got = body_json(post_open(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert_eq!(got.get("cancelled"), Some(&json!(true)));
        assert!(
            host.open_calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_empty(),
            "关闭后晚到的 /open 不得再调用 mh_player_open"
        );
    }

    #[tokio::test]
    async fn post_open_webdav_desktop_forwards_to_host_and_handles_errors() {
        let tmp = TempDir::new("openwddesk");
        let wd_path = "webdav://nas/anime/Frieren/ep01.mkv";
        let mut body = Map::new();
        body.insert("path".into(), json!(wd_path));
        body.insert("start".into(), json!(42.5));

        let host_ok = FakeHost::new(HostKind::Desktop, Ok(json!({"ok": true})));
        let state = make_state(&tmp, json!({}), host_ok.clone());
        let got = body_json(post_open(State(state), axum::Json(body.clone())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)));
        let calls = host_ok.recorded();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "mh_player_open");
        assert_eq!(calls[0].1[0].get("kind"), Some(&json!("url")));
        assert_eq!(calls[0].1[0].get("start"), Some(&json!(42.5)));

        let host_err = FakeHost::new(HostKind::Desktop, Err("ipc dead".into()));
        let state_err = make_state(&tmp, json!({}), host_err);
        let got_err = body_json(post_open(State(state_err), axum::Json(body.clone())).await).await;
        assert_eq!(got_err.get("ok"), Some(&json!(false)));
        assert!(got_err.get("error").and_then(Value::as_str).unwrap_or("").contains("ipc dead"));

        let host_false = FakeHost::new(HostKind::Desktop, Ok(json!({"ok": false, "error": "boom"})));
        let state_false = make_state(&tmp, json!({}), host_false);
        let got_false = body_json(post_open(State(state_false), axum::Json(body)).await).await;
        assert_eq!(got_false.get("ok"), Some(&json!(false)));
        assert_eq!(got_false.get("error"), Some(&json!("boom")));
    }

    #[tokio::test]
    async fn post_open_web_checks_allowed_root() {
        let tmp = TempDir::new("openweb");
        let root = tmp.0.join("anime");
        let series = root.join("Frieren");
        std::fs::create_dir_all(&series).unwrap();
        let allowed_file = series.join("01.mkv");
        let outside_file = tmp.0.join("secret.mkv");
        std::fs::write(&allowed_file, b"v").unwrap();
        std::fs::write(&outside_file, b"s").unwrap();

        let state = make_state(
            &tmp,
            json!({"animeSources": [root.to_string_lossy()]}),
            FakeHost::new(HostKind::Web, Ok(json!({}))),
        );

        let mut b_out = Map::new();
        b_out.insert("path".into(), json!(outside_file.to_string_lossy()));
        let got_out = body_json(post_open(State(state.clone()), axum::Json(b_out)).await).await;
        assert_eq!(got_out.get("ok"), Some(&json!(false)));

        let mut b_in = Map::new();
        b_in.insert("path".into(), json!(allowed_file.to_string_lossy()));
        let got_in = body_json(post_open(State(state), axum::Json(b_in)).await).await;
        assert_eq!(got_in.get("ok"), Some(&json!(true)));
        assert_eq!(got_in.get("web"), Some(&json!(true)));
        assert_eq!(got_in.get("name"), Some(&json!("Frieren · 第 1 话")));
        assert!(got_in
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .starts_with("/api/anime/stream?path="));
    }

    #[tokio::test]
    async fn post_open_desktop_checks_root_and_clamps_invalid_start() {
        let tmp = TempDir::new("opendesk");
        let root = tmp.0.join("anime");
        let series = root.join("Frieren");
        std::fs::create_dir_all(&series).unwrap();
        let allowed_file = series.join("02.mkv");
        let outside_file = tmp.0.join("secret.mkv");
        std::fs::write(&allowed_file, b"v").unwrap();
        std::fs::write(&outside_file, b"s").unwrap();

        let host = FakeHost::new(HostKind::Desktop, Ok(json!({"ok": true})));
        let state = make_state(
            &tmp,
            json!({"animeSources": [root.to_string_lossy()]}),
            host.clone(),
        );

        let mut b_out = Map::new();
        b_out.insert("path".into(), json!(outside_file.to_string_lossy()));
        let got_out = body_json(post_open(State(state.clone()), axum::Json(b_out)).await).await;
        assert_eq!(got_out.get("ok"), Some(&json!(false)));
        assert!(host.recorded().is_empty());

        let mut b_in = Map::new();
        b_in.insert("path".into(), json!(allowed_file.to_string_lossy()));
        b_in.insert("start".into(), json!(-15.0));
        let got_in = body_json(post_open(State(state), axum::Json(b_in)).await).await;
        assert_eq!(got_in.get("ok"), Some(&json!(true)));
        let calls = host.recorded();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "mh_player_open");
        assert_eq!(calls[0].1[0].get("kind"), Some(&json!("file")));
        assert_eq!(calls[0].1[0].get("start"), Some(&json!(0.0)));
        assert_eq!(calls[0].1[0].get("title"), Some(&json!("Frieren · 第 2 话")));
    }

    #[tokio::test]
    async fn post_progress_maps_corrupt_ledger_to_ok_false() {
        let tmp = TempDir::new("progress-corrupt");
        let state = make_state(&tmp, json!({}), Arc::new(NullHost));
        std::fs::write(tmp.data().join("anime.json"), b"{ broken").unwrap();
        let mut body = Map::new();
        body.insert("path".into(), json!("F:/lib/某番/第01话.mp4"));
        body.insert("pos".into(), json!(30.0));
        body.insert("duration".into(), json!(100.0));
        let got = body_json(post_progress(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)), "损坏账本必须 ok:false：{got}");
        let err = got.get("error").and_then(Value::as_str).unwrap_or("");
        assert!(
            err.contains("损坏") || err.contains("隔离") || err.contains("anime.json"),
            "错误应说明损坏/隔离：{err}"
        );
    }

    #[test]
    fn external_open_result_never_marks_seen() {
        let ext = json!({"ok": true, "embedded": false, "progressSupported": false});
        assert!(!open_marks_seen(&ext), "外置播放器不计进度、不标已看");
        let embedded = json!({"ok": true, "embedded": true, "progressSupported": true});
        assert!(open_marks_seen(&embedded), "内嵌播放器保持原已看路径");
        let missing_flag = json!({"ok": true});
        assert!(!open_marks_seen(&missing_flag), "未声明内嵌不得标已看");
    }

    #[test]
    fn parse_detail_sid_accepts_digits_and_rejects_zero_or_junk() {
        assert_eq!(parse_detail_sid("42"), Some(42));
        assert_eq!(parse_detail_sid(" 42 "), Some(42));
        assert_eq!(parse_detail_sid("0"), None);
        assert_eq!(parse_detail_sid("abc"), None);
        assert_eq!(parse_detail_sid(""), None);
        assert_eq!(parse_detail_sid("-3"), None);
    }

    /// 结构测试：等待方在预算内超时回退 timeout，但 spawn 的后台任务不被取消、随后照常完成。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn timeout_branch_keeps_spawned_task_alive() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let done = Arc::new(AtomicBool::new(false));
        let d2 = done.clone();
        let mut handle = tokio::spawn(async move {
            let _ = rx.await; // 未收到信号前不完成（模拟慢任务）
            d2.store(true, Ordering::SeqCst);
            json!({"ok": true})
        });
        // 任务仍在等信号，短预算必然超时
        let waited =
            tokio::time::timeout(std::time::Duration::from_millis(1), &mut handle).await;
        let branch = settle_branch(waited);
        assert_eq!(branch["error"], json!("timeout"), "等待方应在预算内超时回退");
        // 之后让后台任务完成，证明它没被 drop 取消
        let _ = tx.send(());
        let v = handle.await.unwrap();
        assert_eq!(v["ok"], json!(true));
        assert!(done.load(Ordering::SeqCst), "spawn 的后台任务应继续跑完，不被取消");
    }
}
