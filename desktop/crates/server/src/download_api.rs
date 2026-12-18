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

use mh_core::paths::norm_path;

use crate::library_api::{ids_of, shelf};
use crate::library_service::root_of;
use crate::state::AppState;

use mh_core::store::s;

fn jerr(msg: impl Into<String>) -> Response {
    axum::Json(json!({"ok": false, "error": msg.into()})).into_response()
}

/// `POST /api/library/download {ids|id, dest, format}`
pub async fn post_download(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let ids = ids_of(&body);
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
    if let Some(root) = root_of(&cfg) {
        if norm_path(&dest_s) == norm_path(&root.to_string_lossy()) {
            return jerr("这是漫画库目录本身，不能当下载落点");
        }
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
