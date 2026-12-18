//! `/api/queue/*` —— 上传队列的全部动作。
//!
//! 每个"会改状态"的响应都必须带 `queue` 快照：前端 `queueAction` 拿它重画抽屉，
//! 少了这个字段 `renderQueue(undefined)` 会把整个抽屉藏起来
//! （现版 `h_queue_pause` 的注释：点「暂停」抽屉就"消失"了）。
//!

use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::state::AppState;

use mh_core::store::s;

fn paths_of(body: &Map<String, Value>) -> Vec<String> {
    if let Some(arr) = body.get("paths").and_then(Value::as_array) {
        return arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .filter(|p| !p.trim().is_empty())
            .collect();
    }
    let one = s(body.get("path"));
    if one.is_empty() {
        Vec::new()
    } else {
        vec![one]
    }
}

pub async fn get_queue(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(state.queue.snapshot()).into_response()
}

pub async fn post_add(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let paths = paths_of(&body);
    if paths.is_empty() {
        return axum::Json(json!({
            "ok": false, "added": 0, "error": "没给路径",
            "queue": state.queue.snapshot()
        }))
        .into_response();
    }
    let mode = {
        let m = s(body.get("mode"));
        if matches!(m.as_str(), "pages" | "pack" | "link") { m } else { String::new() }
    };
    let cfg = state.config();
    let mut want = s(body.get("store"));
    if !want.is_empty() && state.store.store(&want).is_none() {
        want.clear(); // 库里删掉的 key 不能把书塞进一个不存在的库
    }
    let titles = body
        .get("titles")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    // 分话书的 range 不作为入队前提：上传时会按 `#<子目录>` 现算
    // （见 queue::page_list，旧队列项也不会把整包传一遍）
    let added = state.queue.add(&paths, &titles, &mode, &want, &Map::new(), &cfg);
    axum::Json(json!({
        "ok": true,
        "added": added,
        "store": want,
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

pub async fn post_start(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let paths = paths_of(&body);
    let retried = if paths.is_empty() {
        0
    } else {
        state.queue.revive(&paths)
    };
    let started = state.queue.start(Arc::clone(&state));
    axum::Json(json!({
        "ok": true,
        "started": started,
        "retried": retried,
        "message": state.queue.snapshot().get("message").cloned().unwrap_or(json!("")),
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

pub async fn post_pause(State(state): State<Arc<AppState>>) -> Response {
    let paused = state.queue.pause();
    state.queue.save(); // 暂停后当前这本的进度要留住
    axum::Json(json!({
        "ok": true,
        "paused": paused,
        "message": state.queue.snapshot().get("message").cloned().unwrap_or(json!("")),
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

pub async fn post_resume(State(state): State<Arc<AppState>>) -> Response {
    let resumed = state.queue.resume(Arc::clone(&state));
    axum::Json(json!({
        "ok": true,
        "resumed": resumed,
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

pub async fn post_cancel(State(state): State<Arc<AppState>>) -> Response {
    let ok = state.queue.cancel();
    state.queue.save();
    axum::Json(json!({
        "ok": ok,
        "message": state.queue.snapshot().get("message").cloned().unwrap_or(json!("")),
    }))
    .into_response()
}

pub async fn post_remove(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let paths = paths_of(&body);
    if paths.is_empty() {
        return axum::Json(json!({
            "ok": false, "removed": 0, "error": "没给路径",
            "queue": state.queue.snapshot()
        }))
        .into_response();
    }
    let removed = state.queue.remove(&paths);
    axum::Json(json!({
        "ok": true, "removed": removed,
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

pub async fn post_clear(State(state): State<Arc<AppState>>) -> Response {
    state.queue.clear_finished();
    axum::Json(json!({"ok": true, "queue": state.queue.snapshot()})).into_response()
}

pub async fn post_retry_failed(State(state): State<Arc<AppState>>) -> Response {
    let retried = state.queue.retry_failed();
    if retried == 0 {
        return axum::Json(json!({
            "ok": false, "retried": 0, "note": "没有失败的书记录",
            "queue": state.queue.snapshot(),
        }))
        .into_response();
    }
    state.queue.start(Arc::clone(&state));
    axum::Json(json!({
        "ok": true, "retried": retried,
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

/// 把「用户点的那一个路径」认成**一本书**。
///
/// 只吃一本书：目录里还有好几本时直接说做不到 —— 旧版把根目录传进来，
/// 后端把整个目录当一本书跑 = 空跑一圈（现版 `h_retry` 的注释）。
async fn scan_one(raw: &str) -> Result<String, String> {
    let p = std::path::PathBuf::from(raw);
    if !p.exists() {
        return Err(format!("路径不存在：{}", p.display()));
    }
    if p.is_file() {
        if mh_core::media::is_archive(&p.to_string_lossy()) {
            return Ok(p.to_string_lossy().to_string());
        }
        return Err("这个路径不是图片或压缩包".to_string());
    }
    let probe = p.clone();
    let scan = tokio::task::spawn_blocking(move || mh_core::library::scan(&probe))
        .await
        .map_err(|e| format!("扫描失败：{e}"))?;
    match scan.books.len() {
        0 => Err("这个路径下没找到图片或压缩包".to_string()),
        1 => Ok(scan.books[0].path.clone()),
        n => Err(format!("这是一整个目录（下面有 {n} 本），不是一本书")),
    }
}

/// `POST /api/run  {folder}` —— 生成页那颗「继续跑这本」。
pub async fn post_run(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let raw = s(body.get("folder"));
    if raw.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没有给路径"})).into_response();
    }
    let book = match scan_one(&raw).await {
        Ok(p) => p,
        Err(e) => return axum::Json(json!({"ok": false, "error": e})).into_response(),
    };
    let cfg = state.config();
    let added = state.queue.add(
        std::slice::from_ref(&book),
        &Map::new(),
        "",
        "",
        &Map::new(),
        &cfg,
    );
    let started = state.queue.start(Arc::clone(&state));
    axum::Json(json!({
        "ok": started,
        "added": added,
        "message": state.queue.snapshot().get("message").cloned().unwrap_or(json!("")),
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

/// `POST /api/retry  {folder}` —— 补这一本缺失的图和页。
///
/// 已经传过的页在账本里命中，**秒过不重传**；失败留下的那条要复活，
/// 否则 `add` 按路径去重什么也不加、`start` 又不碰 error 项，按钮就是"点了没反应"。
pub async fn post_retry(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let raw = s(body.get("folder"));
    if raw.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没有给路径"})).into_response();
    }
    let book = match scan_one(&raw).await {
        Ok(p) => p,
        Err(e) => return axum::Json(json!({"ok": false, "error": e})).into_response(),
    };
    let cfg = state.config();
    let added = state.queue.add(
        std::slice::from_ref(&book),
        &Map::new(),
        "",
        "",
        &Map::new(),
        &cfg,
    );
    state.queue.revive(std::slice::from_ref(&book));
    let started = state.queue.start(Arc::clone(&state));
    axum::Json(json!({
        "ok": started,
        "added": added,
        "message": state.queue.snapshot().get("message").cloned().unwrap_or(json!("")),
        "queue": state.queue.snapshot(),
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mh-qapi-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn png(dir: &std::path::Path, name: &str) {
        use base64::Engine;
        let png = base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
            .unwrap();
        std::fs::write(dir.join(name), png).unwrap();
    }

    #[tokio::test]
    async fn scan_one_accepts_a_single_book() {
        let dir = tmp("one");
        let book = dir.join("书A");
        std::fs::create_dir_all(&book).unwrap();
        png(&book, "1.png");
        png(&book, "2.png");
        let got = scan_one(&book.to_string_lossy()).await.expect("应当认成一本");
        assert_eq!(PathBuf::from(got).file_name().unwrap(), "书A");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn scan_one_refuses_a_container_directory() {
        let dir = tmp("many");
        for name in ["书A", "书B"] {
            let b = dir.join(name);
            std::fs::create_dir_all(&b).unwrap();
            png(&b, "1.png");
        }
        let err = scan_one(&dir.to_string_lossy()).await.expect_err("必须拒绝");
        assert!(err.contains("2 本"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn scan_one_reports_missing_and_empty() {
        let dir = tmp("missing");
        let err = scan_one(&dir.join("不存在").to_string_lossy())
            .await
            .expect_err("必须报错");
        assert!(err.contains("路径不存在"), "{err}");
        let err2 = scan_one(&dir.to_string_lossy()).await.expect_err("空目录要报错");
        assert!(err2.contains("没找到"), "{err2}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
