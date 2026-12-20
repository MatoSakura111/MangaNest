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

    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn make_state(tag: &str, cfg: Value) -> (Arc<AppState>, Cleanup) {
        let base = tmp(tag);
        let data = base.join("data");
        let home = base.join("home");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let state = AppState::with_home(
            base.join("web"),
            data,
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            home,
        );
        (state, Cleanup(base))
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn paths_of_prefers_array_and_filters_blanks() {
        let mut body = Map::new();
        body.insert("paths".into(), json!(["a", "  ", 42, "b"]));
        body.insert("path".into(), json!("ignored"));
        assert_eq!(paths_of(&body), vec!["a", "b"]);
    }

    #[test]
    fn paths_of_falls_back_to_single_path() {
        let mut body = Map::new();
        assert!(paths_of(&body).is_empty());
        body.insert("path".into(), json!("   "));
        assert!(paths_of(&body).is_empty());
        body.insert("path".into(), json!(r"D:\manga\book1"));
        assert_eq!(paths_of(&body), vec![r"D:\manga\book1"]);
    }

    #[tokio::test]
    async fn scan_one_handles_archive_and_non_archive_files() {
        let dir = tmp("files");
        let _guard = Cleanup(dir.clone());
        let cbz = dir.join("vol1.cbz");
        let txt = dir.join("readme.txt");
        std::fs::write(&cbz, b"zip").unwrap();
        std::fs::write(&txt, b"hi").unwrap();

        let got = scan_one(&cbz.to_string_lossy()).await.expect("archive accepted");
        assert_eq!(got, cbz.to_string_lossy());
        let err = scan_one(&txt.to_string_lossy()).await.expect_err("txt rejected");
        assert!(err.contains("不是图片或压缩包"), "{err}");
    }

    #[tokio::test]
    async fn post_add_rejects_empty_paths_with_queue_snapshot() {
        let (state, _g) = make_state("addempty", json!({}));
        let got = body_json(post_add(State(state), axum::Json(Map::new())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert_eq!(got.get("added"), Some(&json!(0)));
        assert!(got.get("queue").and_then(Value::as_object).is_some());
    }

    #[tokio::test]
    async fn post_add_clears_unknown_store_and_keeps_known_store() {
        let cfg = json!({
            "stores": [{"key": "tg1", "provider": "telegram", "chatId": "-1", "botToken": "T"}],
            "defaultStore": "tg1"
        });
        let (state, _g) = make_state("addstore", cfg);

        let mut b1 = Map::new();
        b1.insert("path".into(), json!(r"D:\m\book1"));
        b1.insert("mode".into(), json!("bogus"));
        b1.insert("store".into(), json!("ghost"));
        let g1 = body_json(post_add(State(state.clone()), axum::Json(b1)).await).await;
        assert_eq!(g1.get("ok"), Some(&json!(true)));
        assert_eq!(g1.get("added"), Some(&json!(1)));
        assert_eq!(g1.get("store"), Some(&json!("")));
        assert!(g1.get("queue").and_then(Value::as_object).is_some());

        let mut b2 = Map::new();
        b2.insert("path".into(), json!(r"D:\m\book2"));
        b2.insert("mode".into(), json!("pack"));
        b2.insert("store".into(), json!("tg1"));
        let g2 = body_json(post_add(State(state), axum::Json(b2)).await).await;
        assert_eq!(g2.get("ok"), Some(&json!(true)));
        assert_eq!(g2.get("added"), Some(&json!(1)));
        assert_eq!(g2.get("store"), Some(&json!("tg1")));
    }

    #[tokio::test]
    async fn post_remove_validates_empty_and_removes_item() {
        let (state, _g) = make_state("remove", json!({}));
        let empty = body_json(post_remove(State(state.clone()), axum::Json(Map::new())).await).await;
        assert_eq!(empty.get("ok"), Some(&json!(false)));
        assert_eq!(empty.get("removed"), Some(&json!(0)));
        assert!(empty.get("queue").and_then(Value::as_object).is_some());

        let mut add = Map::new();
        add.insert("path".into(), json!(r"D:\m\book1"));
        let _ = post_add(State(state.clone()), axum::Json(add)).await;

        let mut rem = Map::new();
        rem.insert("paths".into(), json!([r"D:\m\book1"]));
        let got = body_json(post_remove(State(state), axum::Json(rem)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)));
        assert_eq!(got.get("removed"), Some(&json!(1)));
        assert!(got.get("queue").and_then(Value::as_object).is_some());
    }

    #[tokio::test]
    async fn post_pause_clear_and_retry_failed_return_queue_snapshot() {
        let (state, _g) = make_state("snaps", json!({}));

        let paused = body_json(post_pause(State(state.clone())).await).await;
        assert_eq!(paused.get("ok"), Some(&json!(true)));
        assert!(paused.get("queue").and_then(Value::as_object).is_some());

        let cleared = body_json(post_clear(State(state.clone())).await).await;
        assert_eq!(cleared.get("ok"), Some(&json!(true)));
        assert!(cleared.get("queue").and_then(Value::as_object).is_some());

        let retried = body_json(post_retry_failed(State(state)).await).await;
        assert_eq!(retried.get("ok"), Some(&json!(false)));
        assert_eq!(retried.get("retried"), Some(&json!(0)));
        assert!(retried.get("queue").and_then(Value::as_object).is_some());
    }

    #[tokio::test]
    async fn post_run_and_post_retry_reject_empty_and_missing_folder() {
        let (state, g) = make_state("runretry", json!({}));
        let missing = g.0.join("no-such-book").to_string_lossy().to_string();

        let r_empty = body_json(post_run(State(state.clone()), axum::Json(Map::new())).await).await;
        assert_eq!(r_empty.get("ok"), Some(&json!(false)));
        assert!(r_empty.get("error").and_then(Value::as_str).unwrap_or("").contains("路径"));

        let mut b_miss = Map::new();
        b_miss.insert("folder".into(), json!(missing));
        let r_miss = body_json(post_run(State(state.clone()), axum::Json(b_miss.clone())).await).await;
        assert_eq!(r_miss.get("ok"), Some(&json!(false)));
        assert!(r_miss.get("error").and_then(Value::as_str).unwrap_or("").contains("不存在"));

        let t_empty = body_json(post_retry(State(state.clone()), axum::Json(Map::new())).await).await;
        assert_eq!(t_empty.get("ok"), Some(&json!(false)));

        let t_miss = body_json(post_retry(State(state), axum::Json(b_miss)).await).await;
        assert_eq!(t_miss.get("ok"), Some(&json!(false)));
        assert!(t_miss.get("error").and_then(Value::as_str).unwrap_or("").contains("不存在"));
    }
}
