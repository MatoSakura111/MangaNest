//! 书元数据接口：读 / 单本写 / 批量写 / 从文件名预演。
//!
//! 全部只碰 `data/meta.json`，不开压缩包（除了读 ComicInfo 那一下）、不联网。

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use mh_core::bookmeta::Meta;

use crate::state::AppState;

fn jerr(msg: impl Into<String>) -> Response {
    axum::Json(json!({"ok": false, "error": msg.into()})).into_response()
}

fn q1(q: &HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

/// `GET /api/book/meta?path=` —— 作者/标签/简介（手填 > ComicInfo > 文件名）。
pub async fn get_meta(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = q1(&q, "path");
    if path.trim().is_empty() {
        return jerr("缺少 path");
    }
    let data = state.data_dir.clone();
    let got = tokio::task::spawn_blocking(move || {
        let meta = Meta::new(&data);
        mh_core::bookmeta::of(&meta, &path)
    })
    .await;
    match got {
        Ok(mut v) => {
            if let Some(o) = v.as_object_mut() {
                o.insert("ok".into(), json!(true));
            }
            axum::Json(v).into_response()
        }
        Err(e) => jerr(format!("读取失败：{e}")),
    }
}

/// `POST /api/book/meta {path, meta}` —— 手填覆盖；空串 = 清掉那一项。
pub async fn post_meta(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if path.is_empty() {
        return jerr("缺少 path");
    }
    let fields = body
        .get("meta")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let data = state.data_dir.clone();
    let got = tokio::task::spawn_blocking(move || {
        let meta = Meta::new(&data);
        meta.put(&path, &fields)
    })
    .await;
    match got {
        Ok(v) => {
            if v.get("ok").and_then(Value::as_bool) == Some(true) {
                state.sync.mark_dirty(false);
            }
            axum::Json(v).into_response()
        }
        Err(e) => jerr(format!("保存失败：{e}")),
    }
}

/// `POST /api/book/meta/batch` —— 两种用法都认：
/// `{paths, set, overwrite, addTags?}` 与 `{items:[{path, meta}], overwrite}`。
pub async fn post_batch(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let overwrite = body.get("overwrite").and_then(Value::as_bool).unwrap_or(false);
    let items: Vec<Value> = match body.get("items").and_then(Value::as_array) {
        Some(a) => a.clone(),
        None => {
            let Some(paths) = body.get("paths").and_then(Value::as_array) else {
                return jerr("要传 paths 或 items 数组");
            };
            let Some(set) = body.get("set").and_then(Value::as_object) else {
                return jerr("set 必须是对象");
            };
            let add_tags = body.get("addTags").cloned();
            paths
                .iter()
                .filter_map(Value::as_str)
                .map(|p| {
                    let mut row = json!({"path": p, "meta": set});
                    if let Some(t) = &add_tags {
                        if let Some(o) = row.as_object_mut() {
                            o.insert("addTags".into(), t.clone());
                        }
                    }
                    row
                })
                .collect()
        }
    };
    if items.is_empty() {
        return jerr("没有要改的书");
    }
    if items.len() > mh_core::bookmeta::MAX_BATCH {
        return jerr(format!(
            "一次最多 {} 本，请分批提交",
            mh_core::bookmeta::MAX_BATCH
        ));
    }
    let data = state.data_dir.clone();
    let got = tokio::task::spawn_blocking(move || {
        let meta = Meta::new(&data);
        meta.put_many(&items, overwrite)
    })
    .await;
    match got {
        Ok(v) => {
            if v.get("ok").and_then(Value::as_bool) == Some(true) {
                state.sync.mark_dirty(false);
            }
            axum::Json(v).into_response()
        }
        Err(e) => jerr(format!("保存失败：{e}")),
    }
}

/// `POST /api/book/meta/plan {paths}` —— 预览"从文件名能猜出什么作者"。
///
/// 只读手填表和文件名：几百本也是毫秒级；`blocked` 标出"已有手填、不会被覆盖"。
pub async fn post_plan(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let paths: Vec<String> = body
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if paths.is_empty() {
        return jerr("要传 paths 数组");
    }
    let data = state.data_dir.clone();
    let got = tokio::task::spawn_blocking(move || {
        let meta = Meta::new(&data);
        meta.name_plan(&paths)
    })
    .await;
    match got {
        Ok(rows) => {
            let matched = rows
                .iter()
                .filter(|r| r.get("author").and_then(Value::as_str).unwrap_or("").len() > 0)
                .count();
            let blocked = rows
                .iter()
                .filter(|r| {
                    r.get("blocked").and_then(Value::as_bool).unwrap_or(false)
                        && r.get("author").and_then(Value::as_str).unwrap_or("").len() > 0
                })
                .count();
            axum::Json(json!({
                "ok": true, "rows": rows, "total": rows.len(),
                "matched": matched, "blocked": blocked,
            }))
            .into_response()
        }
        Err(e) => jerr(format!("读取失败：{e}")),
    }
}
