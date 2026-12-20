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

    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn make_isolated_state(tag: &str, cfg: Value, fake: Arc<Fake>) -> (Arc<AppState>, Cleanup) {
        let dir = temp_data(tag, cfg);
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let state = AppState::with_home(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            crate::cloud::Hub::with_transport(fake),
            home,
        );
        (state, Cleanup(dir))
    }

    struct MockDriver {
        listed: Result<Vec<(String, u64)>, String>,
        delete_fails: std::collections::HashSet<String>,
        calls: Mutex<Vec<String>>,
    }

    impl crate::cloud::Driver for MockDriver {
        fn key(&self) -> &str {
            "mock"
        }
        fn label(&self) -> &str {
            "Mock"
        }
        fn provider(&self) -> &'static str {
            "s3"
        }
        fn public_base(&self) -> String {
            String::new()
        }
        fn put_page<'a>(
            &'a self,
            _data: Vec<u8>,
            _book_id: &'a str,
            _page_no: usize,
            _caption: &'a str,
        ) -> BoxFut<'a, DResult<String>> {
            Box::pin(async { Err("unused".into()) })
        }
        fn put_pack<'a>(
            &'a self,
            _path: &'a std::path::Path,
            _book_id: &'a str,
            _title: &'a str,
        ) -> BoxFut<'a, DResult<crate::cloud::PackRef>> {
            Box::pin(async { Err("unused".into()) })
        }
        fn get_to<'a>(
            &'a self,
            _reference: &'a str,
            _dest: &'a std::path::Path,
        ) -> BoxFut<'a, DResult<u64>> {
            Box::pin(async { Err("unused".into()) })
        }
        fn probe<'a>(&'a self) -> BoxFut<'a, (bool, Value)> {
            Box::pin(async { (true, json!({})) })
        }
        fn usage<'a>(&'a self) -> BoxFut<'a, crate::cloud::Usage> {
            Box::pin(async { crate::cloud::Usage::unknown(0) })
        }
        fn list_prefix<'a>(
            &'a self,
            prefix: &'a str,
            _limit: usize,
        ) -> BoxFut<'a, DResult<Vec<(String, u64)>>> {
            self.calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!("LIST:{prefix}"));
            let res = self.listed.clone();
            Box::pin(async move { res })
        }
        fn delete<'a>(&'a self, key: &'a str) -> BoxFut<'a, DResult<()>> {
            self.calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!("DEL:{key}"));
            let fail = self.delete_fails.contains(key);
            let long_err = "e".repeat(80);
            Box::pin(async move {
                if fail {
                    Err(long_err)
                } else {
                    Ok(())
                }
            })
        }
    }

    fn s3_cfg() -> Value {
        json!({
            "stores": [{
                "key": "r2", "label": "R2", "provider": "s3",
                "endpoint": "https://acc.r2.cloudflarestorage.com",
                "region": "auto", "bucket": "manga",
                "accessKey": "ak", "secretKey": "sk",
                "publicBase": "https://pub.example.com", "prefix": "mh"
            }],
            "defaultStore": "r2"
        })
    }

    #[tokio::test]
    async fn probe_empty_key_never_touches_network() {
        let fake = Fake::new(Vec::new());
        let (state, _g) = make_isolated_state("emptykey", tg_cfg(), fake.clone());
        let got = body_json(post_probe(State(state), axum::Json(Map::new())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert_eq!(fake.count(), 0);
    }

    #[tokio::test]
    async fn post_import_empty_store_returns_error() {
        let fake = Fake::new(Vec::new());
        let (state, _g) = make_isolated_state("impempty", tg_cfg(), fake.clone());
        let got = body_json(post_import(State(state), axum::Json(Map::new())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert!(got.get("error").and_then(Value::as_str).unwrap_or("").contains("key"));
        assert_eq!(fake.count(), 0);
    }

    #[tokio::test]
    async fn post_delete_validates_targets_and_unknown_store() {
        let fake = Fake::new(Vec::new());
        let (state, _g) = make_isolated_state("delval", tg_cfg(), fake.clone());

        let got1 = body_json(post_delete(State(state.clone()), axum::Json(Map::new())).await).await;
        assert_eq!(got1.get("ok"), Some(&json!(false)));
        assert_eq!(fake.count(), 0);

        let mut b2 = Map::new();
        b2.insert("store".into(), json!("missing"));
        b2.insert("ids".into(), json!(["abc"]));
        let got2 = body_json(post_delete(State(state), axum::Json(b2)).await).await;
        assert_eq!(got2.get("ok"), Some(&json!(false)));
        assert!(got2.get("error").and_then(Value::as_str).unwrap_or("").contains("不存在"));
        assert_eq!(fake.count(), 0);
    }

    #[tokio::test]
    async fn delete_objects_formats_prefixes_deletes_keys_and_truncates_errors() {
        let mut fails = std::collections::HashSet::new();
        fails.insert("mh/b1/2.jpg".to_string());
        let drv = MockDriver {
            listed: Ok(vec![("mh/b1/1.jpg".into(), 10), ("mh/b1/2.jpg".into(), 20)]),
            delete_fails: fails,
            calls: Mutex::new(Vec::new()),
        };
        let (deleted, errors) =
            delete_objects(&drv, "mh", &["b1".into()], &["loose.jpg".into()]).await;
        assert_eq!(deleted, 2);
        assert_eq!(errors.len(), 1);
        assert!(errors[0].starts_with("mh/b1/2.jpg："));
        assert_eq!(errors[0].chars().count(), "mh/b1/2.jpg：".chars().count() + 60);
        let calls = drv.calls.lock().unwrap().clone();
        assert_eq!(
            calls,
            vec!["LIST:mh/b1/", "DEL:mh/b1/1.jpg", "DEL:mh/b1/2.jpg", "DEL:loose.jpg"]
        );

        let drv_err = MockDriver {
            listed: Err("cannot list".into()),
            delete_fails: std::collections::HashSet::new(),
            calls: Mutex::new(Vec::new()),
        };
        let (d2, e2) = delete_objects(&drv_err, "", &["0123456789abcdef".into()], &[]).await;
        assert_eq!(d2, 0);
        assert_eq!(e2.len(), 1);
        assert!(e2[0].starts_with("0123456789ab：列不出来"), "{}", e2[0]);
        assert_eq!(drv_err.calls.lock().unwrap().clone(), vec!["LIST:0123456789abcdef/"]);

        let drv_mb = MockDriver {
            listed: Err("cannot list".into()),
            delete_fails: std::collections::HashSet::new(),
            calls: Mutex::new(Vec::new()),
        };
        let mb_id = "某中文书名超过十二字节啊";
        let (d3, e3) = delete_objects(&drv_mb, "", &[mb_id.into()], &[]).await;
        assert_eq!(d3, 0);
        assert_eq!(e3.len(), 1);
        assert!(e3[0].starts_with("某中文书名超过十二字节啊：列不出来"), "{}", e3[0]);
    }

    fn put_rec(index: &mh_core::index::Index, path: &str, v: Value) {
        index.put(path, v.as_object().unwrap().clone()).unwrap();
    }

    #[tokio::test]
    async fn post_delete_telegram_cleans_only_matching_ledger_entries() {
        let cfg = json!({
            "stores": [
                {"key": "main", "label": "TG", "provider": "telegram",
                 "chatId": "-100", "botToken": "T", "workersBase": "https://w.dev"},
                {"key": "other", "label": "TG2", "provider": "telegram",
                 "chatId": "-200", "botToken": "T2", "workersBase": "https://w2.dev"}
            ],
            "defaultStore": "main"
        });
        let fake = Fake::new(Vec::new());
        let (state, _g) = make_isolated_state("deltg", cfg, fake.clone());

        let path_by_id = r"D:\lib\match_id";
        let bid = mh_core::bookid::book_id_str(path_by_id);
        put_rec(&state.index, path_by_id, json!({"path": path_by_id, "title": "A"}));
        put_rec(
            &state.index,
            r"D:\lib\match_cloud",
            json!({"path": r"D:\lib\match_cloud", "cloudId": "cid1", "store": "main"}),
        );
        put_rec(
            &state.index,
            r"D:\lib\other_store",
            json!({"path": r"D:\lib\other_store", "cloudId": "cid1", "store": "other"}),
        );

        let mut keys_only = Map::new();
        keys_only.insert("store".into(), json!("main"));
        keys_only.insert("keys".into(), json!(["k1"]));
        let gk = body_json(post_delete(State(state.clone()), axum::Json(keys_only)).await).await;
        assert_eq!(gk.get("ledger"), Some(&json!(0)));
        assert_eq!(gk.get("messages"), Some(&json!(false)));
        assert_eq!(state.index.all().len(), 3);

        let mut by_ids = Map::new();
        by_ids.insert("store".into(), json!("main"));
        by_ids.insert("ids".into(), json!([bid, "cid1"]));
        let got = body_json(post_delete(State(state.clone()), axum::Json(by_ids)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)));
        assert_eq!(got.get("deleted"), Some(&json!(0)));
        assert_eq!(got.get("ledger"), Some(&json!(2)));
        assert_eq!(got.get("messages"), Some(&json!(false)));
        assert_eq!(state.index.all().len(), 1);
        assert_eq!(fake.count(), 0);
    }

    #[tokio::test]
    async fn post_delete_s3_caps_errors_at_six() {
        let mut contents = String::new();
        for i in 0..8 {
            contents.push_str(&format!("<Contents><Key>mh/b1/{i}.jpg</Key><Size>1</Size></Contents>"));
        }
        let xml = format!(
            "<ListBucketResult><IsTruncated>false</IsTruncated>{contents}</ListBucketResult>"
        );
        let mut replies = vec![Ok(HttpResponse {
            status: 200,
            body: xml.into_bytes(),
        })];
        for _ in 0..8 {
            replies.push(Ok(HttpResponse {
                status: 500,
                body: b"err".to_vec(),
            }));
        }
        let fake = Fake::new(replies);
        let (state, _g) = make_isolated_state("dels3", s3_cfg(), fake);
        let mut body = Map::new();
        body.insert("store".into(), json!("r2"));
        body.insert("ids".into(), json!(["b1"]));
        let got = body_json(post_delete(State(state), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)));
        assert_eq!(got.get("deleted"), Some(&json!(0)));
        assert_eq!(got.get("messages"), Some(&json!(true)));
        assert_eq!(got.get("errors").and_then(Value::as_array).map(Vec::len), Some(6));
    }

    #[tokio::test]
    async fn post_backfill_handles_unknown_store_and_list_error() {
        let fake = Fake::new(Vec::new());
        let (state, _g) = make_isolated_state("bf1", tg_cfg(), fake.clone());

        let mut b_miss = Map::new();
        b_miss.insert("store".into(), json!("nope"));
        let g1 = body_json(post_backfill(State(state.clone()), axum::Json(b_miss)).await).await;
        assert_eq!(g1.get("ok"), Some(&json!(false)));
        assert!(g1.get("error").and_then(Value::as_str).unwrap_or("").contains("nope"));

        let g2 = body_json(post_backfill(State(state), axum::Json(Map::new())).await).await;
        assert_eq!(g2.get("ok"), Some(&json!(false)));
        assert!(g2.get("error").and_then(Value::as_str).unwrap_or("").contains("列不了这个库"));
        assert_eq!(fake.count(), 0);
    }

    #[tokio::test]
    async fn post_backfill_skips_existing_wrong_store_and_no_ref_and_writes_missing() {
        let existing_path = r"D:\lib\existing";
        let missing_path = r"D:\lib\missing";
        let existing_bid = mh_core::bookid::book_id_str(existing_path);
        let xml = format!(
            "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>mh/{existing_bid}/mh.json</Key><Size>12</Size></Contents></ListBucketResult>"
        );
        let fake = Fake::new(vec![
            Ok(HttpResponse {
                status: 200,
                body: xml.into_bytes(),
            }),
            Ok(HttpResponse {
                status: 200,
                body: Vec::new(),
            }),
            Ok(HttpResponse {
                status: 200,
                body: Vec::new(),
            }),
        ]);
        let (state, _g) = make_isolated_state("bf2", s3_cfg(), fake.clone());
        put_rec(
            &state.index,
            existing_path,
            json!({"path": existing_path, "title": "Old", "store": "r2", "fileId": "f1"}),
        );
        put_rec(
            &state.index,
            missing_path,
            json!({"path": missing_path, "title": "New", "store": "r2", "pageFiles": {"1": "k1"}, "totalCount": 5}),
        );
        put_rec(
            &state.index,
            r"D:\lib\default_store_book",
            json!({"path": r"D:\lib\default_store_book", "title": "DefaultStore", "fileId": "f3"}),
        );
        put_rec(
            &state.index,
            r"D:\lib\noref",
            json!({"path": r"D:\lib\noref", "title": "NoRef", "store": "r2"}),
        );
        put_rec(
            &state.index,
            r"D:\lib\other",
            json!({"path": r"D:\lib\other", "title": "Other", "store": "x", "fileId": "f2"}),
        );

        let got = body_json(post_backfill(State(state), axum::Json(Map::new())).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)), "{got}");
        assert_eq!(got.get("written"), Some(&json!(2)));
        assert_eq!(got.get("skipped"), Some(&json!(1)));
        assert_eq!(got.get("failed"), Some(&json!([])));
        assert_eq!(fake.count(), 3);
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
                id.chars().take(12).collect::<String>(),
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
    let default_store = crate::cloud::default_key(&cfg);
    let (mut written, mut skipped) = (0usize, 0usize);
    let mut failed = Vec::new();
    for (bid, rec) in led.uniq() {
        let rec_store = rec
            .get("store")
            .and_then(Value::as_str)
            .filter(|x| !x.is_empty())
            .unwrap_or(default_store.as_str());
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
