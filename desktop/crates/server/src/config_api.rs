//! `/api/config` 与 `/api/progress`（P1 第一批真正由 Rust 服务的端点）。
//!
//! | 端点 | 返回 |
//! |---|---|
//! | `GET /api/config` | `{"config": {...}}` —— 密钥字段经 `mask_config_for_client` 打码 |
//! | `POST /api/config` | `{"ok":true,"config":{...打码...}}`；被拒时 `{"ok":false,"key","error"}` + 400 |
//! | `GET /api/progress` | `{"progress":{...},"readerMode":"..."}` |
//! | `POST /api/progress` | `{"ok": bool}` |
//!
//! 密钥契约与 `/api/channels` 一致：客户端拿打码值，原样回传（或留空）= 不改动，
//! 由 `restore_config_secrets` 在合并前还原为内存真值；内部 Rust 服务始终直接读
//! `state.store.config()` 明文，不走 HTTP `/api/config`。

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use std::sync::Arc;

use mh_core::roots;
use mh_core::store::{mask_config_for_client, restore_config_secrets};

use crate::state::AppState;

/// `GET /api/version` —— 版本号的唯一出口。
///
/// 前端启动时拿它覆盖 `core.js` 里那个兜底值；页脚显示的数据目录也来自这里。
/// 少了它，纯 Rust 模式下页脚会写「.13 · 数据目录：undefined」。
pub async fn get_version(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(json!({
        "version": mh_core::APP_VERSION,
        "dataDir": state.data_dir.to_string_lossy(),
        "webDir": state.web_root.to_string_lossy(),
        "platform": "windows",
        "backend": mh_core::APP_VERSION,
    }))
    .into_response()
}

fn json_err(status: StatusCode, body: Value) -> Response {
    (status, axum::Json(body)).into_response()
}

/// 解析请求体：必须是 JSON 对象，否则回一句人话（不许静默当 `{}` 继续跑）。
fn parse_object(body: &Bytes) -> Result<Map<String, Value>, Response> {
    if body.is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(m)) => Ok(m),
        Ok(_) => Err(json_err(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": "请求体必须是 JSON 对象"}),
        )),
        Err(e) => Err(json_err(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "error": format!("请求体不是合法 JSON：{e}")}),
        )),
    }
}

/// `GET /api/config`
pub async fn get_config(State(state): State<Arc<AppState>>) -> Response {
    let masked = mask_config_for_client(&state.store.config());
    axum::Json(json!({ "config": masked })).into_response()
}

/// 出厂外观（与 `desktop/web/look-core.js` 的 `FACTORY_LOOK` 同值：白玉）。
///
/// 配置里还没有 `look`（新装 / 新数据目录）时必须输出这一份，不能回 `{}`：
/// 回 `{}` 会让首帧脚本退回 localStorage 里的旧外观（换装 / 换端口前的暗色），
/// 前端 `loadLook` 也会把空对象迁成暗夜釉色 —— 新装第一屏就变成暗色。
const FACTORY_LOOK_JSON: &str = r##"{"bg":"#eef2f8","accent":"#1f6feb","autoAccent":true,"darkMode":false,"tone":"light","maskRatio":0.16,"cardAlpha":0.05,"scrimBlur":0,"bgZoom":100,"bgPosX":50,"bgPosY":50,"radius":18,"bgSat":90,"bgBri":106,"bgCont":96,"glassTint":"#fbfcff","wash":"#ffffff","washA":0.16,"lv":8}"##;

/// `/veil.js` —— 启动遮罩的同步脚本。
///
/// config.json 里的 `look` 是唯一真源：遮罩在首帧就要按用户预设上色，
/// 等不到异步的 `/api/config`，由服务端直接生成同步脚本，首帧即按预设上色。
pub async fn get_veil_js(State(state): State<Arc<AppState>>) -> Response {
    let saved = state.store.config().get("look").cloned().unwrap_or(Value::Null);
    let valid = saved
        .get("bg")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let body = if valid {
        serde_json::to_string(&saved).unwrap_or_else(|_| FACTORY_LOOK_JSON.to_string())
    } else {
        FACTORY_LOOK_JSON.to_string()
    };
    let js = format!("window.MH_LOOK = {body};\n");
    (
        [
            (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        js,
    )
        .into_response()
}

/// `POST /api/config` —— 合并保存，**没有键白名单**（C3）。
fn reset_proxy_clients(state: &AppState, patch: &Map<String, Value>) {
    crate::cloud::proxy::invalidate();
    crate::webdav::invalidate_cache();
    crate::webdav::clear_proxy_clients();
    state.online.clear_clients();
    crate::cloud::clear_client_pool();
    let new_proxy = patch
        .get("httpProxy")
        .and_then(Value::as_str)
        .unwrap_or("");
    crate::onsrc_http::set_http_proxy(new_proxy);
}

/// 缓存位置校验：先合并 patch 再校验，不许是根，也不许放在库目录里。
fn validate_cache_root(prev_cfg: &Map<String, Value>, patch: &Map<String, Value>) -> Result<(), Response> {
    let Some(cache) = patch
        .get("cacheRoot")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return Ok(());
    };
    if let Some(why) = roots::reject_reason(cache) {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "key": "cacheRoot",
                   "error": format!("缓存位置不能用：{why}（{cache}）")}),
        ));
    }
    let mut merged = prev_cfg.clone();
    for (k, v) in patch {
        merged.insert(k.clone(), v.clone());
    }
    let mut libs: Vec<String> = Vec::new();
    if let Some(m) = merged.get("mangaRoot").and_then(Value::as_str) {
        libs.push(m.to_string());
    }
    for k in ["animeRoot", "animeSources"] {
        match merged.get(k) {
            Some(Value::Array(a)) => libs.extend(a.iter().filter_map(|v| v.as_str().map(str::to_string))),
            Some(Value::String(s)) if !s.is_empty() => libs.push(s.clone()),
            _ => {}
        }
    }
    if let Some(why) = roots::cache_root_conflict(cache, &libs) {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            json!({"ok": false, "key": "cacheRoot", "error": why}),
        ));
    }
    Ok(())
}

/// 保存配置时判断 `cloudSyncEnabled` 是否由「开」变「关」（只在该键真正变化时返回真）。
fn cloud_sync_just_disabled(prev: &Map<String, Value>, patch: &Map<String, Value>) -> bool {
    let before = prev.get("cloudSyncEnabled").and_then(Value::as_bool).unwrap_or(false);
    let after = patch.get("cloudSyncEnabled").and_then(Value::as_bool);
    matches!(after, Some(false)) && before
}

pub async fn post_config(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let patch = match parse_object(&body) {
        Ok(m) => m,
        Err(resp) => return resp,
    };

    // 唯一的闸口：所有写 mangaRoot 的入口最终都发到这里
    for (key, label) in [("mangaRoot", "漫画主目录"), ("downloadRoot", "下载目录")] {
        if let Some(v) = patch.get(key).and_then(Value::as_str) {
            if let Some(why) = roots::reject_reason(v) {
                return json_err(
                    StatusCode::BAD_REQUEST,
                    json!({
                        "ok": false, "key": key,
                        "error": format!("{label}不能用：{why}。请选里面装漫画的那一层目录（{v}）")
                    }),
                );
            }
        }
    }

    let prev_cfg = state.store.config();
    let patch = restore_config_secrets(&patch, &prev_cfg);
    let old_manga_root = prev_cfg
        .get("mangaRoot")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if let Err(resp) = validate_cache_root(&prev_cfg, &patch) {
        return resp;
    }

    let old_sub = state
        .store
        .config()
        .get("animeOnsrcSubscription")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let new_sub = patch
        .get("animeOnsrcSubscription")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string());
    // 保存配置要落盘（fsync）：放阻塞线程池，别卡 async worker；错误不吞。
    let store_for_save = Arc::clone(&state.store);
    let patch_for_save = patch.clone();
    let cfg = match tokio::task::spawn_blocking(move || store_for_save.save_config(&patch_for_save))
        .await
    {
        Ok(v) => v,
        Err(e) => {
            return json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"ok": false, "error": format!("保存配置失败：{e}")}),
            )
        }
    };
    if patch.contains_key("httpProxy") {
        reset_proxy_clients(&state, &patch);
    }
    // 用户关闭云同步：清 dirty/重试，保留 last_etag 便于再开启时做一次增量。
    if cloud_sync_just_disabled(&prev_cfg, &patch) {
        state.sync.disable();
    }
    if let Some(new_root) = patch.get("mangaRoot").and_then(Value::as_str) {
        if new_root.trim() != old_manga_root {
            state.library.bust(None);
        }
    }
    if let Some(new_sub) = new_sub {
        if new_sub != old_sub {
            let st = state.clone();
            tokio::spawn(async move {
                crate::anime_onsrc_auto::refresh_subscription(st).await;
            });
        }
    }
    if patch.keys().any(|k| crate::sync_snapshot::SNAPSHOT_CONFIG_KEYS.contains(&k.as_str())) {
        state.sync.mark_dirty(false);
    }
    let masked = mask_config_for_client(&cfg);
    axum::Json(json!({ "ok": true, "config": masked })).into_response()
}

/// `GET /api/progress`
pub async fn get_progress(State(state): State<Arc<AppState>>) -> Response {
    // store.progress() 的形状已经是 {"progress":{...},"readerMode":"..."}
    axum::Json(state.store.progress()).into_response()
}

/// `POST /api/progress`
pub async fn post_progress(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let patch = match parse_object(&body) {
        Ok(m) => m,
        Err(resp) => return resp,
    };
    let flush = patch.get("flushSync").and_then(Value::as_bool).unwrap_or(false);
    // 进度写要落盘（fsync）：放阻塞线程池；错误不吞。
    let store = Arc::clone(&state.store);
    let patch_for_write = patch.clone();
    let ok = match tokio::task::spawn_blocking(move || store.set_progress(&patch_for_write)).await {
        Ok(v) => v,
        Err(e) => {
            return json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"ok": false, "error": format!("进度写入失败：{e}")}),
            )
        }
    };
    if ok {
        state.sync.mark_dirty(flush);
    }
    axum::Json(json!({ "ok": ok })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_body_is_empty_patch() {
        assert!(parse_object(&Bytes::new()).unwrap().is_empty());
    }

    #[test]
    fn non_object_body_is_rejected_with_reason() {
        let err = parse_object(&Bytes::from_static(b"[1,2]")).unwrap_err();
        assert_eq!(err.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn invalid_json_is_rejected_with_reason() {
        let err = parse_object(&Bytes::from_static(b"{oops")).unwrap_err();
        assert_eq!(err.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn cloud_sync_disable_transition_detected() {
        let on = json!({"cloudSyncEnabled": true}).as_object().cloned().unwrap();
        let off = json!({"cloudSyncEnabled": false}).as_object().cloned().unwrap();
        let none = Map::new();
        assert!(cloud_sync_just_disabled(&on, &off), "开→关 应触发 disable");
        assert!(!cloud_sync_just_disabled(&on, &on), "未变化不触发");
        assert!(!cloud_sync_just_disabled(&none, &off), "本来就没开不触发");
        assert!(!cloud_sync_just_disabled(&on, &none), "本次未提该键不触发");
        assert!(!cloud_sync_just_disabled(&off, &on), "关→开 不触发");
    }
}
