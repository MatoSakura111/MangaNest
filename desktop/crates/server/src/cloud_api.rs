//! `/api/store/probe` 与 `/api/stores/usage` —— 设置页那两颗「测试」。
//!
//! 两条铁律（现版 `api_config.py` 的注释）：
//!
//! 1. **探活只读**：Telegram 走 `getMe`、S3 走列一次桶。**不写测试对象** ——
//!    在用户桶/频道里留垃圾，比"没验到写"更糟。
//! 2. **key 必须真的存在**：拿一个还没保存的 key 去测，若退回默认库会回"通了"。
//!    假绿比不测更坏，所以这里先 `store.store(key).is_none()` 直接拒绝。

use std::sync::Arc;

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::state::AppState;

use mh_core::store::s;

/// `POST /api/store/probe  {key}` → `{ok, key, provider, info}` / `{ok:false, error}`
pub async fn post_probe(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let key = s(body.get("key"));
    if key.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没给库的 key"})).into_response();
    }
    if state.store.store(&key).is_none() {
        return axum::Json(json!({
            "ok": false,
            "error": format!("没有这个库：{key}（先点「保存库设置」）"),
        }))
        .into_response();
    }

    let cfg = state.config();
    let drv = match state.cloud.driver(&cfg, &key).await {
        Ok(d) => d,
        Err(e) => return axum::Json(json!({"ok": false, "error": e})).into_response(),
    };
    let (ok, info) = drv.probe().await;
    if !ok {
        // 失败时 info 是一句人话（字符串），不许空着让界面显示"未知错误"
        let why = info
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| info.to_string());
        return axum::Json(json!({"ok": false, "key": drv.key(), "error": why})).into_response();
    }
    axum::Json(json!({
        "ok": true,
        "key": drv.key(),
        "provider": drv.provider(),
        "info": info,
    }))
    .into_response()
}

/// `GET /api/stores/usage` → 每个库现在占了多少、还能传多少。
///
/// ⚠ 这是**真去列桶**（S3 没有"查账户已用"的接口）。一个 2000 张图的桶是
/// 3 次 List、几百毫秒，所以只在打开设置页 / 点刷新时调，别轮询。
pub async fn get_usage(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config();
    let rows = state.store.stores();
    let mut out = Vec::new();
    for row in rows {
        let key = s(row.get("key"));
        let mut item = json!({
            "key": key,
            "label": s(row.get("label")),
            "provider": s(row.get("provider")),
            "kind": s(row.get("kind")),
        });
        match state.cloud.driver(&cfg, &key).await {
            Err(why) => {
                item["bytes"] = Value::Null;
                item["objects"] = Value::Null;
                item["quota"] = json!(0);
                item["exact"] = json!(false);
                item["error"] = json!(why);
            }
            Ok(drv) => {
                let u = drv.usage().await;
                if let Value::Object(map) = u.to_json() {
                    for (k, v) in map {
                        item[k] = v;
                    }
                }
            }
        }
        out.push(item);
    }
    axum::Json(json!({"ok": true, "stores": out})).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, Transport};
    use crate::host::NullHost;
    use std::collections::VecDeque;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    struct Fake {
        replies: Mutex<VecDeque<DResult<HttpResponse>>>,
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Fake {
        fn new(replies: Vec<DResult<HttpResponse>>) -> Arc<Self> {
            Arc::new(Self {
                replies: Mutex::new(replies.into()),
                seen: Mutex::new(Vec::new()),
            })
        }
        fn count(&self) -> usize {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).len()
        }
    }

    impl Transport for Fake {
        fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            self.seen
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(req);
            let mut g = self.replies.lock().unwrap_or_else(|e| e.into_inner());
            match g.pop_front() {
                Some(r) => Box::pin(async move { r }),
                None => Box::pin(async { Err("fake: 没有更多预设响应".to_string()) }),
            }
        }
    }

    fn temp_data(tag: &str, cfg: Value) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mh-cloudapi-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        dir
    }

    fn make_state(dir: &PathBuf, fake: Arc<Fake>) -> Arc<AppState> {
        AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            crate::cloud::Hub::with_transport(fake),
        )
    }

    async fn body_json(resp: Response) -> Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("应当读得到 body");
        serde_json::from_slice(&bytes).expect("应当是 JSON")
    }

    fn tg_cfg() -> Value {
        json!({
            "stores": [{"key": "main", "label": "TG", "provider": "telegram",
                        "chatId": "-100", "botToken": "T", "workersBase": "https://w.dev"}],
            "defaultStore": "main"
        })
    }

    #[tokio::test]
    async fn probe_ok_returns_provider_and_no_write() {
        let dir = temp_data("ok", tg_cfg());
        let fake = Fake::new(vec![Ok(HttpResponse {
            status: 200,
            body: br#"{"ok":true,"result":{"id":1,"username":"mybot"}}"#.to_vec(),
        })]);
        let state = make_state(&dir, fake.clone());
        let mut body = Map::new();
        body.insert("key".into(), json!("main"));
        let got = body_json(post_probe(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)), "{got}");
        assert_eq!(
            got.get("provider").and_then(Value::as_str),
            Some("telegram")
        );
        assert_eq!(fake.count(), 1, "探活只许读（getMe），不许往频道里发东西");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn probe_unknown_key_never_touches_network() {
        let dir = temp_data("unknown", tg_cfg());
        let fake = Fake::new(Vec::new());
        let state = make_state(&dir, fake.clone());
        let mut body = Map::new();
        body.insert("key".into(), json!("nope"));
        let got = body_json(post_probe(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        let err = got.get("error").and_then(Value::as_str).unwrap_or("");
        assert!(err.contains("nope"), "{err}");
        assert_eq!(fake.count(), 0, "库不存在就不该发请求（假绿比不测更坏）");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn probe_failure_is_a_sentence_not_a_blank() {
        let dir = temp_data("fail", tg_cfg());
        let fake = Fake::new(vec![Ok(HttpResponse {
            status: 401,
            body: br#"{"ok":false,"description":"Unauthorized"}"#.to_vec(),
        })]);
        let state = make_state(&dir, fake);
        let mut body = Map::new();
        body.insert("key".into(), json!("main"));
        let got = body_json(post_probe(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        let err = got.get("error").and_then(Value::as_str).unwrap_or("");
        assert!(err.contains("Unauthorized"), "错误要原样带出来：{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn usage_reports_unknown_for_telegram() {
        let dir = temp_data("usage", tg_cfg());
        let fake = Fake::new(Vec::new());
        let state = make_state(&dir, fake);
        let got = body_json(get_usage(State(state)).await).await;
        let stores = got
            .get("stores")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        assert_eq!(stores.len(), 1);
        assert_eq!(stores[0].get("bytes"), Some(&Value::Null), "不知道 ≠ 0");
        assert_eq!(stores[0].get("exact"), Some(&json!(false)));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// `GET /api/cloud/list[?fresh=1]` —— 云端页的全部数据。
///
/// 平时走「上次结果」（6 小时内直接回，0 网络），`fresh=1` 才是那颗刷新按钮。
pub async fn get_list(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Response {
    let fresh = params.get("fresh").map(|v| v == "1").unwrap_or(false);
    axum::Json(crate::cloudlist::collect(&state, fresh).await).into_response()
}

/// `GET /api/cloud/audit?store=` —— 以桶里实际对象为准的体检。
pub async fn get_audit(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Response {
    let store = params.get("store").map(String::as_str).unwrap_or("");
    axum::Json(crate::cloudlist::audit(&state, store).await).into_response()
}

/// `POST /api/cloud/import  {store, ids?}` —— 把云端书放进书库（不下载）。
pub async fn post_import(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let store = s(body.get("store"));
    if store.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没给库的 key"})).into_response();
    }
    let ids: Vec<String> = body
        .get("ids")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .filter(|x| !x.trim().is_empty())
                .collect()
        })
        .unwrap_or_default();
    axum::Json(crate::cloudlist::import(&state, &store, &ids).await).into_response()
}

async fn delete_objects(
    driver: &dyn crate::cloud::Driver,
    prefix: &str,
    ids: &[String],
    keys: &[String],
) -> (usize, Vec<String>) {
    let mut deleted = 0;
    let mut errors = Vec::new();
    for id in ids {
        let head = if prefix.is_empty() {
            format!("{id}/")
        } else {
            format!("{prefix}/{id}/")
        };
        match driver.list_prefix(&head, 100_000).await {
            Ok(rows) => {
                for (key, _) in rows {
                    match driver.delete(&key).await {
                        Ok(_) => deleted += 1,
                        Err(e) => errors
                            .push(format!("{key}：{}", e.chars().take(60).collect::<String>())),
                    }
                }
            }
            Err(e) => errors.push(format!(
                "{}：列不出来（{}）",
                &id[..id.len().min(12)],
                e.chars().take(60).collect::<String>()
            )),
        }
    }
    for key in keys {
        match driver.delete(key).await {
            Ok(_) => deleted += 1,
            Err(e) => errors.push(format!("{key}：{}", e.chars().take(60).collect::<String>())),
        }
    }
    (deleted, errors)
}

fn remove_ledger(
    state: &Arc<AppState>,
    default_store: &str,
    store: &str,
    ids: &[String],
) -> (usize, Vec<String>) {
    let mut removed = 0;
    let mut errors = Vec::new();
    for record in state.index.all() {
        let path = record.get("path").and_then(Value::as_str).unwrap_or("");
        if path.is_empty() {
            continue;
        }
        let id = mh_core::bookid::book_id_str(path);
        let cloud_id = record.get("cloudId").and_then(Value::as_str).unwrap_or("");
        if !ids.contains(&id) && !ids.contains(&cloud_id.to_string()) {
            continue;
        }
        let record_store = record
            .get("store")
            .and_then(Value::as_str)
            .filter(|x| !x.is_empty())
            .unwrap_or(default_store);
        if record_store != store {
            continue;
        }
        match state.index.remove(path) {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(e) => errors.push(format!(
                "账本：{}",
                e.to_string().chars().take(60).collect::<String>()
            )),
        }
    }
    (removed, errors)
}

/// `POST /api/cloud/delete  {store, ids?, keys?}` —— 从云端删书。
///
/// 两条边界必须照实说（不许假成功）：
/// - **本机文件一个都不动**；
/// - Telegram 频道里的消息删不掉（Bot API 没有这个能力），那种库只清账本，
///   返回 `messages:false`，前端照实写。
pub async fn post_delete(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let store = s(body.get("store"));
    let ids: Vec<String> = body
        .get("ids")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let keys: Vec<String> = body
        .get("keys")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() && keys.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没说要删哪本"})).into_response();
    }
    let cfg = state.config();
    let def = crate::cloud::default_key(&cfg);
    let want = if store.is_empty() {
        def.clone()
    } else {
        store.clone()
    };
    let Some(row) = state.store.store(&want) else {
        return axum::Json(json!({"ok": false, "error": "这个库不存在"})).into_response();
    };
    let drv = match state.cloud.driver(&cfg, &want).await {
        Ok(d) => d,
        Err(e) => return axum::Json(json!({"ok": false, "error": e})).into_response(),
    };
    let prefix = row
        .get("prefix")
        .and_then(Value::as_str)
        .unwrap_or("mh")
        .trim_matches('/')
        .to_string();
    let can_delete = drv.supports_delete();
    let (deleted, mut errors) = if can_delete {
        delete_objects(drv.as_ref(), &prefix, &ids, &keys).await
    } else {
        (0, Vec::new())
    };
    // 只删散对象时不动账本；按 id 删除时同时清理同库记录。
    let (removed, mut ledger_errors) = if ids.is_empty() {
        (0, Vec::new())
    } else {
        remove_ledger(&state, &def, &want, &ids)
    };
    errors.append(&mut ledger_errors);
    if removed > 0 {
        state.sync.mark_dirty(false);
    }
    axum::Json(json!({
        "ok": errors.is_empty(),
        "deleted": deleted,
        "ledger": removed,
        "messages": can_delete,
        "errors": errors.into_iter().take(6).collect::<Vec<_>>(),
    }))
    .into_response()
}

/// `POST /api/cloud/backfill  {store}` —— 把本机账本里的书名写到云端。
///
/// 只写**桶里确实还没有**的那几本：先列一遍前缀，已有的跳过。
pub async fn post_backfill(
    State(state): State<Arc<AppState>>,
    axum::Json(body): axum::Json<Map<String, Value>>,
) -> Response {
    let store = s(body.get("store"));
    let cfg = state.config();
    let want = if store.is_empty() {
        crate::cloud::default_key(&cfg)
    } else {
        store
    };
    let Some(row) = state.store.store(&want) else {
        return axum::Json(json!({"ok": false, "error": format!("没有这个库：{want}")}))
            .into_response();
    };
    let drv = match state.cloud.driver(&cfg, &want).await {
        Ok(d) => d,
        Err(e) => return axum::Json(json!({"ok": false, "error": e})).into_response(),
    };
    let prefix = row
        .get("prefix")
        .and_then(Value::as_str)
        .unwrap_or("mh")
        .trim_matches('/')
        .to_string();
    let head = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let keys: std::collections::HashSet<String> = match drv.list_prefix(&head, 100_000).await {
        Ok(rows) => rows.into_iter().map(|(k, _)| k).collect(),
        Err(e) => {
            return axum::Json(json!({"ok": false, "error": format!("列不了这个库：{e}")}))
                .into_response()
        }
    };
    let led = crate::cloudlist::Ledger::build(&state.index);
    let (mut written, mut skipped) = (0usize, 0usize);
    let mut failed = Vec::new();
    for (bid, rec) in led.uniq() {
        let rec_store = rec
            .get("store")
            .and_then(Value::as_str)
            .filter(|x| !x.is_empty())
            .unwrap_or("main");
        if rec_store != want {
            continue;
        }
        let has_ref = rec
            .get("pageFiles")
            .and_then(Value::as_object)
            .map(|m| !m.is_empty())
            .unwrap_or(false)
            || rec
                .get("fileId")
                .and_then(Value::as_str)
                .map(|x| !x.is_empty())
                .unwrap_or(false);
        if !has_ref {
            continue;
        }
        let bucket = led.bucket_id(&bid, Some(rec));
        let meta_key = if prefix.is_empty() {
            format!("{bucket}/mh.json")
        } else {
            format!("{prefix}/{bucket}/mh.json")
        };
        if keys.contains(&meta_key) {
            skipped += 1;
            continue;
        }
        let title = rec.get("title").and_then(Value::as_str).unwrap_or("");
        let pages = rec.get("totalCount").and_then(Value::as_u64).unwrap_or(0) as usize;
        match crate::cloud::meta::ensure(&drv, &bucket, title, pages).await {
            Ok(_) => written += 1,
            Err(e) => failed.push(json!({"title": title, "error": e})),
        }
    }
    axum::Json(json!({
        "ok": true, "written": written, "skipped": skipped, "failed": failed,
    }))
    .into_response()
}
