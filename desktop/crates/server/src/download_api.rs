//! `/api/library/download` + 下载任务的两条动作（取消 / 清已完成）。
//!
//! 立刻返回，活由 `Downloads` 线程干；进度从 `/api/status.download` 出。
//! 现版 2026-10-29 之前这里只认单本 `id`，而前端发的是 `ids` 数组 →
//! 每次点「下载」都回「找不到这本书」，前端又不看 `ok:false`，
//! 界面看到的就是「显示正在下载后毫无动静」。所以这里**必须**：
//!
//! 1. `ids` 数组与单本 `id` 都认；
//! 2. 落点不能是漫画库本身（否则"下载"会把包塞进书架、变成一本新书）；
//! 3. 一本都找不到时明确回 `ok:false`，前端会照实提示。

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::library_api::{ids_of, shelf};
use crate::library_service::root_of;
use crate::state::AppState;

use mh_core::store::s;

fn jerr(msg: impl Into<String>) -> Response {
    axum::Json(json!({"ok": false, "error": msg.into()})).into_response()
}

/// 下载落点安全校验：拒绝漫画库根本身**及其子目录**、盘根、data/extras/cacheRoot/downloadRoot，
/// 以及含 `..` 的路径。用 `canonicalize_lenient`（末级不存在时向上找已存在祖先再拼回）+
/// 预拒 `..` + 组件级 `Path::starts_with`，`D:\Manga` 不会误判 `D:\Manga2`。
/// 返回规范化后的落点（仅用于判定；实际建目录/落盘仍用调用方原始绝对路径）。
pub fn validate_download_dest(
    dest: &std::path::Path,
    manga_root: Option<&std::path::Path>,
    cfg: &Map<String, Value>,
    data_dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    if mh_core::paths::has_dotdot(dest) {
        return Err("落点目录不能包含 ..".to_string());
    }
    let target = mh_core::paths::canonicalize_lenient(dest)
        .ok_or_else(|| "落点目录无法解析".to_string())?;
    if target.parent().is_none() {
        return Err("不能直接落到盘根".to_string());
    }
    // 漫画库根本身及其任意子路径都拒（保留下载专用根，别把包塞进书架）。
    if let Some(root) = manga_root {
        if let Some(rc) = mh_core::paths::canonicalize_lenient(root) {
            if target == rc {
                return Err("这是漫画库目录本身，不能当下载落点".to_string());
            }
            if target.starts_with(&rc) {
                return Err("这是漫画库目录下的子路径，不能当下载落点".to_string());
            }
        }
    }
    // data / extras / cacheRoot / downloadRoot 配置根（含其子路径）。
    let mut banned: Vec<std::path::PathBuf> = vec![data_dir.to_path_buf()];
    if let Some(parent) = data_dir.parent() {
        banned.push(parent.join("data"));
        banned.push(parent.join("extras"));
    }
    banned.push(data_dir.join("extras"));
    for key in ["cacheRoot", "downloadRoot"] {
        if let Some(sv) = cfg.get(key).and_then(Value::as_str) {
            if !sv.trim().is_empty() {
                banned.push(std::path::PathBuf::from(sv.trim()));
            }
        }
    }
    for b in &banned {
        if let Some(bc) = mh_core::paths::canonicalize_lenient(b) {
            if target == bc || target.starts_with(&bc) {
                return Err("落点不能是 data/extras/cacheRoot/downloadRoot 目录".to_string());
            }
        }
    }
    Ok(target)
}

/// `POST /api/library/download {ids|id, dest, format}`
pub async fn post_download(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let mut ids = ids_of(&body);
    if ids.is_empty() {
        match body.get("id") {
            Some(Value::String(x)) if !x.trim().is_empty() => ids.push(x.trim().to_string()),
            Some(Value::Number(n)) => ids.push(n.to_string()),
            _ => {}
        }
    }
    let fmt = {
        let f = s(body.get("format")).to_lowercase();
        match f.as_str() {
            "zip" | "pdf" => f,
            _ => "folder".to_string(),
        }
    };
    let dest_raw = s(body.get("dest"));
    if dest_raw.is_empty() {
        return jerr("没给落点目录（设置页的「取回目录」或当场选一个）");
    }
    // 相对路径按进程 cwd 解析成绝对路径 —— 落点必须是"看得见在哪"的
    let dest = std::path::absolute(&dest_raw).unwrap_or_else(|_| dest_raw.clone().into());
    let dest_s = dest.to_string_lossy().to_string();

    let cfg = state.config();
    let manga_root = root_of(&cfg);
    // 严格落点校验：拒漫画库根本身及其子目录、盘根、data/extras/cacheRoot/downloadRoot、含 `..`。
    if let Err(e) = validate_download_dest(&dest, manga_root.as_deref(), &cfg, &state.data_dir) {
        return jerr(e);
    }
    if let Err(e) = std::fs::create_dir_all(&dest) {
        return jerr(format!("落点目录建不出来：{e}"));
    }
    if ids.is_empty() {
        return jerr("没选书");
    }

    let books = shelf(&state, &cfg).await;
    let mut by_id: HashMap<String, &Value> = HashMap::new();
    for b in &books {
        let id = match b.get("id") {
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::String(x)) => x.clone(),
            _ => continue,
        };
        by_id.insert(id, b);
    }
    let mut picked: Vec<Value> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    for id in &ids {
        match by_id.get(id.trim()) {
            Some(b) => picked.push((*b).clone()),
            None => missing.push(id.clone()),
        }
    }
    if picked.is_empty() {
        return jerr("这些书在书库里找不到了（刷新一下漫画库再试）");
    }

    /* `perBook:false` = 合并下载：多本按传入顺序拼进同一个 zip / PDF / 图集目录（只建一条任务）。
       单本永远按本处理；旧调用方不传 perBook 时保持原来的每本一个输出。 */
    let per_book = body
        .get("perBook")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let merged = !per_book && matches!(fmt.as_str(), "zip" | "pdf" | "folder") && picked.len() > 1;
    // 落盘前复查（建目录后完整 canonicalize 再确认一次，防并发换库/软链绕过）。
    if let Err(e) = validate_download_dest(&dest, manga_root.as_deref(), &cfg, &state.data_dir) {
        return jerr(e);
    }
    let (added, dup) = if merged {
        let name = s(body.get("name"));
        state
            .downloads
            .add_merged(&picked, &dest_s, &fmt, &state.index, &name)
    } else {
        state.downloads.add(&picked, &dest_s, &fmt, &state.index)
    };
    let started = state.downloads.start(Arc::clone(&state));
    let snap = state.downloads.snapshot();
    let running = started
        || snap
            .get("running")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    axum::Json(json!({
        "ok": true,
        "started": added,
        "skipped": dup.len(),
        "missing": missing,
        "dest": dest_s,
        "format": fmt,
        "merged": merged,
        "running": running,
        "download": snap,
    }))
    .into_response()
}

pub async fn post_cancel(State(state): State<Arc<AppState>>) -> Response {
    let cancelled = state.downloads.cancel();
    let snap = state.downloads.snapshot();
    let msg = {
        let m = s(snap.get("message"));
        if m.is_empty() {
            "现在没有在下载的任务".to_string()
        } else {
            m
        }
    };
    axum::Json(json!({
        "ok": cancelled,
        "message": msg,
        "download": snap,
    }))
    .into_response()
}

pub async fn post_clear(State(state): State<Arc<AppState>>) -> Response {
    state.downloads.clear_finished();
    axum::Json(json!({"ok": true, "download": state.downloads.snapshot()})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "mh-dlapi-{tag}-{}-{}",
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
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn make_state(tmp: &TempDir, cfg: Value) -> Arc<AppState> {
        std::fs::write(
            tmp.0.join("data").join("config.json"),
            serde_json::to_vec(&cfg).unwrap(),
        )
        .unwrap();
        AppState::with_home(
            tmp.0.join("web"),
            tmp.0.join("data"),
            Arc::new(crate::host::NullHost),
            crate::cloud::Hub::real(),
            tmp.0.join("home"),
        )
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn download_dest_rejects_library_root_and_subdir_and_dotdot() {
        let tmp = TempDir::new("dstguard");
        let root = tmp.0.join("library");
        std::fs::create_dir_all(root.join("book")).unwrap();
        let data_dir = tmp.0.join("data");
        let cfg = Map::new();

        // 漫画库根本身拒绝
        assert!(validate_download_dest(&root, Some(root.as_path()), &cfg, &data_dir).is_err());
        // 库根子目录拒绝
        assert!(validate_download_dest(
            &root.join("book"),
            Some(root.as_path()),
            &cfg,
            &data_dir
        )
        .is_err());
        // 含 .. 的逃逸别名拒绝
        let alias = root.join("book").join("..").join("..").join("out");
        assert!(validate_download_dest(&alias, Some(root.as_path()), &cfg, &data_dir).is_err());
        // 库外合法落点（尚未创建）通过
        let out = tmp.0.join("outside").join("newdir");
        assert!(validate_download_dest(&out, Some(root.as_path()), &cfg, &data_dir).is_ok());
    }

    #[tokio::test]
    async fn jerr_returns_ok_false_and_error() {
        let got = body_json(jerr("bad input")).await;
        assert_eq!(got, json!({"ok": false, "error": "bad input"}));
    }

    #[tokio::test]
    async fn post_download_rejects_empty_dest() {
        let tmp = TempDir::new("emptydest");
        let state = make_state(&tmp, json!({}));
        let got = body_json(post_download(State(state), axum::Json(Map::new())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert!(got.get("error").and_then(Value::as_str).unwrap_or("").contains("落点目录"));
    }

    #[tokio::test]
    async fn post_download_rejects_manga_root_as_dest() {
        let tmp = TempDir::new("rootdest");
        let root = tmp.0.join("library");
        std::fs::create_dir_all(&root).unwrap();
        let state = make_state(&tmp, json!({"mangaRoot": root.to_string_lossy()}));

        let mut body = Map::new();
        body.insert("dest".into(), json!(root.to_string_lossy().replace('\\', "/")));
        body.insert("ids".into(), json!(["1"]));
        let got = body_json(post_download(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert!(got.get("error").and_then(Value::as_str).unwrap_or("").contains("漫画库目录本身"));
    }

    #[tokio::test]
    async fn post_download_rejects_file_as_dest() {
        let tmp = TempDir::new("filedest");
        let not_a_dir = tmp.0.join("file.txt");
        std::fs::write(&not_a_dir, b"x").unwrap();
        let state = make_state(&tmp, json!({}));

        let mut body = Map::new();
        body.insert("dest".into(), json!(not_a_dir.to_string_lossy()));
        body.insert("ids".into(), json!(["1"]));
        let got = body_json(post_download(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert!(got.get("error").and_then(Value::as_str).unwrap_or("").contains("建不出来"));
    }

    #[tokio::test]
    async fn post_download_rejects_empty_and_unknown_ids() {
        let tmp = TempDir::new("ids");
        let root = tmp.0.join("library");
        let dest = tmp.0.join("out");
        std::fs::create_dir_all(&root).unwrap();
        let state = make_state(&tmp, json!({"mangaRoot": root.to_string_lossy()}));

        let mut b_empty = Map::new();
        b_empty.insert("dest".into(), json!(dest.to_string_lossy()));
        let g1 = body_json(post_download(State(state.clone()), axum::Json(b_empty)).await).await;
        assert_eq!(g1.get("ok"), Some(&json!(false)));
        assert!(g1.get("error").and_then(Value::as_str).unwrap_or("").contains("没选书"));

        let mut b_miss = Map::new();
        b_miss.insert("dest".into(), json!(dest.to_string_lossy()));
        b_miss.insert("ids".into(), json!(["999999"]));
        let g2 = body_json(post_download(State(state), axum::Json(b_miss)).await).await;
        assert_eq!(g2.get("ok"), Some(&json!(false)));
        assert!(g2.get("error").and_then(Value::as_str).unwrap_or("").contains("找不到"));
    }

    #[tokio::test]
    async fn post_download_accepts_single_id_and_normalizes_format() {
        use base64::Engine;
        let tmp = TempDir::new("singleok");
        let root = tmp.0.join("library");
        let book = root.join("SampleBook");
        let dest = tmp.0.join("out");
        std::fs::create_dir_all(&book).unwrap();
        let png = base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
            .unwrap();
        std::fs::write(book.join("1.png"), png).unwrap();

        let state = make_state(&tmp, json!({"mangaRoot": root.to_string_lossy()}));
        let cfg = state.config();
        let books = shelf(&state, &cfg).await;
        assert_eq!(books.len(), 1);
        let id = books[0]
            .get("id")
            .and_then(Value::as_u64)
            .expect("book must have numeric id");

        let mut body = Map::new();
        body.insert("id".into(), json!(id));
        body.insert("dest".into(), json!(dest.to_string_lossy()));
        body.insert("format".into(), json!("RAR"));
        let got = body_json(post_download(State(state.clone()), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)), "{got}");
        assert_eq!(got.get("format"), Some(&json!("folder")));
        assert_eq!(got.get("started"), Some(&json!(1)));
        assert_eq!(got.get("skipped"), Some(&json!(0)));
        assert_eq!(got.get("missing"), Some(&json!([])));
        assert_eq!(got.get("merged"), Some(&json!(false)));
        assert!(got.get("download").and_then(Value::as_object).is_some());

        // 等后台本地复制线程收敛，避免临时目录在线程还在读盘时被删
        for _ in 0..50 {
            if state.downloads.snapshot().get("running") == Some(&json!(false)) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn post_cancel_and_post_clear_when_idle_return_snapshot() {
        let tmp = TempDir::new("idle");
        let state = make_state(&tmp, json!({}));

        let cancelled = body_json(post_cancel(State(state.clone())).await).await;
        assert_eq!(cancelled.get("ok"), Some(&json!(false)));
        assert_eq!(cancelled.get("message"), Some(&json!("现在没有在下载的任务")));
        assert!(cancelled.get("download").and_then(Value::as_object).is_some());

        let cleared = body_json(post_clear(State(state)).await).await;
        assert_eq!(cleared.get("ok"), Some(&json!(true)));
        assert!(cleared.get("download").and_then(Value::as_object).is_some());
    }
}
