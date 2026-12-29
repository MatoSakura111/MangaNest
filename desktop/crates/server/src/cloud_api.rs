//! `/api/store/probe` 与 `/api/stores/usage` —— 设置页那两颗「测试」。
//!
//! 两条铁律（现版 `api_config.py` 的注释）：
//!
//! 1. **探活只读**：Telegram 走 `getMe`、S3 走列一次桶。**不写测试对象** ——
//!    在用户桶/频道里留垃圾，比"没验到写"更糟。
//! 2. **key 必须真的存在**：拿一个还没保存的 key 去测，若退回默认库会回"通了"。
//!    假绿比不测更坏，所以这里先 `store.store(key).is_none()` 直接拒绝。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::state::AppState;
use crate::cloudlist::{
    collect_telegraph_targets, collect_tg_plan, reconcile_s3_ledger, reconcile_tg_ledger,
    remove_ledger_records, update_telegraph_placeholders,
};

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
    async fn post_delete_background_reports_progress_and_clears_ledger() {
        let xml = "<ListBucketResult><IsTruncated>false</IsTruncated>\
            <Contents><Key>mh/b1/1.jpg</Key><Size>1</Size></Contents>\
            <Contents><Key>mh/b1/2.jpg</Key><Size>1</Size></Contents></ListBucketResult>"
            .to_string();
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
        let (state, _g) = make_isolated_state("delbg", s3_cfg(), fake);
        std::fs::write(state.data_dir.join("cloud_cache.json"), b"{}").unwrap();
        put_rec(
            &state.index,
            "cloud:/r2/b1",
            json!({"path":"cloud:/r2/b1","cloudId":"b1","store":"r2","title":"Screenshots"}),
        );
        let mut body = Map::new();
        body.insert("store".into(), json!("r2"));
        body.insert("ids".into(), json!(["b1"]));
        body.insert("background".into(), json!(true));
        let got = body_json(post_delete(State(state.clone()), axum::Json(body)).await).await;
        assert_eq!(got["ok"], json!(true), "{got}");
        assert_eq!(got["background"], json!(true));
        let id = got["taskId"].as_str().expect("taskId").to_string();
        let mut last = Value::Null;
        for _ in 0..200 {
            let mut q = HashMap::new();
            q.insert("id".to_string(), id.clone());
            let v = body_json(get_delete_status(State(state.clone()), Query(q)).await).await;
            if v.get("finished") == Some(&json!(true)) {
                last = v;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(last["finished"], json!(true), "{last}");
        assert_eq!(last["success"], json!(true), "{last}");
        assert_eq!(last["deleted"], json!(2));
        assert_eq!(last["ledger"], json!(1));
        assert_eq!(last["total"], json!(2));
        assert_eq!(last["done"], json!(2));
        assert!(state.index.get("cloud:/r2/b1").is_none(), "账本要清掉");
        assert!(
            !state.data_dir.join("cloud_cache.json").exists(),
            "删完必须清掉云端清单缓存"
        );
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

    fn raw_books(state: &Arc<AppState>, entries: Vec<(&str, Value)>) {
        let mut books = Map::new();
        for (key, v) in entries {
            books.insert(key.to_string(), v);
        }
        state.index.replace_books(books).unwrap();
    }

    async fn wait_job(state: &Arc<AppState>, id: &str) -> Value {
        let mut last = Value::Null;
        for _ in 0..200 {
            let mut q = HashMap::new();
            q.insert("id".to_string(), id.to_string());
            let v = body_json(get_delete_status(State(state.clone()), Query(q)).await).await;
            if v.get("finished") == Some(&json!(true)) {
                last = v;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        last
    }

    #[tokio::test]
    async fn delete_ledger_matches_finish_pages_shape_without_path_field() {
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
        let (state, _g) = make_isolated_state("delshape", cfg, fake.clone());
        let key = "d:/lib/real_book";
        let bid = mh_core::bookid::book_id_str(key);
        raw_books(
            &state,
            vec![
                (
                    key,
                    json!({
                        "title": "真实上传", "channel": "-100", "store": "main",
                        "kind": "photo", "mode": "pages",
                        "pages": [{"num": 1, "url": "https://pub.example.com/x", "images": 2}],
                        "pageFiles": {"1": "F1", "2": "F2"},
                        "pageNames": {"1": "001.jpg", "2": "002.jpg"},
                        "pageMsgIds": {"1": 11, "2": 12},
                        "cloudId": "cid-real", "uploadedCount": 2, "totalCount": 2,
                        "partial": false
                    }),
                ),
                (
                    "d:/lib/other_store_same_cid",
                    json!({
                        "title": "别库同 cid", "store": "other",
                        "pageFiles": {"1": "O1"}, "cloudId": "cid-real"
                    }),
                ),
            ],
        );
        let mut body = Map::new();
        body.insert("store".into(), json!("main"));
        body.insert("ids".into(), json!([bid]));
        let got = body_json(post_delete(State(state.clone()), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(true)), "{got}");
        assert_eq!(got.get("ledger"), Some(&json!(1)), "无 path 的真实记录也要能删掉：{got}");
        assert_eq!(state.index.len(), 1, "别的库同 id 不许误删");
        assert_eq!(fake.count(), 0, "同步清理账本不联网");
    }

    #[tokio::test]
    async fn post_delete_background_partial_s3_failure_reconciles_refs_and_keeps_record() {
        let xml = "<ListBucketResult><IsTruncated>false</IsTruncated>\
            <Contents><Key>mh/b1part/p0001.jpg</Key><Size>1</Size></Contents>\
            <Contents><Key>mh/b1part/p0002.jpg</Key><Size>1</Size></Contents>\
            <Contents><Key>mh/b1part/p0003.jpg</Key><Size>1</Size></Contents></ListBucketResult>"
            .to_string();
        let fake = Fake::new(vec![
            Ok(HttpResponse { status: 200, body: xml.into_bytes() }),
            Ok(HttpResponse { status: 200, body: Vec::new() }),
            Ok(HttpResponse { status: 500, body: b"boom".to_vec() }),
            Ok(HttpResponse { status: 200, body: Vec::new() }),
        ]);
        let (state, _g) = make_isolated_state("delpart", s3_cfg(), fake);
        raw_books(
            &state,
            vec![(
                "cloud:/r2/b1part",
                json!({
                    "title": "部分失败", "store": "r2", "cloudId": "b1part",
                    "pageFiles": {
                        "1": "mh/b1part/p0001.jpg",
                        "2": "mh/b1part/p0002.jpg",
                        "3": "mh/b1part/p0003.jpg"
                    },
                    "pageNames": {"1": "1.jpg", "2": "2.jpg", "3": "3.jpg"},
                    "pageMsgIds": {"1": 1, "2": 2, "3": 3},
                    "pages": [{"url": "https://pub.example.com/p1", "images": 3}],
                    "uploadedCount": 3, "totalCount": 3
                }),
            )],
        );
        let mut body = Map::new();
        body.insert("store".into(), json!("r2"));
        body.insert("ids".into(), json!(["b1part"]));
        body.insert("background".into(), json!(true));
        let got = body_json(post_delete(State(state.clone()), axum::Json(body)).await).await;
        let id = got["taskId"].as_str().expect("taskId").to_string();
        let last = wait_job(&state, &id).await;
        assert_eq!(last["finished"], json!(true), "{last}");
        assert_eq!(last["success"], json!(false), "{last}");
        assert_eq!(last["failed"], json!(1), "{last}");
        assert_eq!(last["deleted"], json!(2), "{last}");
        assert_eq!(last["total"], json!(3), "{last}");
        assert_eq!(last["done"], json!(3), "{last}");
        assert_eq!(last["ledger"], json!(0), "有失败绝不能清整条账本");
        let rec = state.index.get("cloud:/r2/b1part").expect("记录还在");
        assert_eq!(rec["pageFiles"], json!({"2": "mh/b1part/p0002.jpg"}), "失败的页要留着供重试：{rec:?}");
        assert_eq!(rec["pageNames"], json!({"2": "2.jpg"}));
        assert_eq!(rec["pageMsgIds"], json!({"2": 2}));
        assert_eq!(rec["uploadedCount"], json!(1));
        assert_eq!(
            mh_core::index::uploaded_count(&rec),
            1,
            "重传时已删页不会再被当成已传跳过"
        );
    }

    #[tokio::test]
    async fn post_delete_background_tg_deletes_messages_and_cleans_ledger() {
        let fake = Fake::new(vec![
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":false,"description":"Bad Request: message can't be deleted"}"#.to_vec(),
            }),
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":true,"result":true}"#.to_vec(),
            }),
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":false,"description":"Bad Request: message to delete not found"}"#.to_vec(),
            }),
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":true,"result":true}"#.to_vec(),
            }),
        ]);
        let (state, _g) = make_isolated_state("deltgjob", tg_cfg(), fake.clone());
        let k1 = "d:/lib/tg_book";
        let bid1 = mh_core::bookid::book_id_str(k1);
        let k2 = "d:/lib/tg_old";
        let bid2 = mh_core::bookid::book_id_str(k2);
        raw_books(
            &state,
            vec![
                (
                    k1,
                    json!({
                        "title": "TG 新书", "store": "main", "kind": "photo", "mode": "pages",
                        "pageFiles": {"1": "F1", "2": "F2", "3": "F3"},
                        "pageNames": {"1": "1.jpg", "2": "2.jpg", "3": "3.jpg"},
                        "pageMsgIds": {"1": 101, "2": 102, "3": 103},
                        "pages": [], "uploadedCount": 3, "totalCount": 3
                    }),
                ),
                (
                    k2,
                    json!({
                        "title": "TG 老书", "store": "main", "kind": "photo", "mode": "pages",
                        "pageFiles": {"1": "OLDF1"}, "pages": [], "totalCount": 1
                    }),
                ),
            ],
        );
        let mut body = Map::new();
        body.insert("store".into(), json!("main"));
        body.insert("ids".into(), json!([bid1, bid2]));
        body.insert("background".into(), json!(true));
        let got = body_json(post_delete(State(state.clone()), axum::Json(body)).await).await;
        assert_eq!(got["ok"], json!(true), "{got}");
        let id = got["taskId"].as_str().expect("taskId").to_string();
        let last = wait_job(&state, &id).await;
        assert_eq!(last["finished"], json!(true), "{last}");
        assert_eq!(last["success"], json!(true), "{last}");
        assert_eq!(last["messages"], json!(true), "{last}");
        assert_eq!(last["deleted"], json!(3), "成功 + not found 都算删掉：{last}");
        assert_eq!(last["total"], json!(4), "3 条消息 + 1 张无 id 老图：{last}");
        assert_eq!(last["done"], json!(4), "{last}");
        assert_eq!(last["ledger"], json!(2), "{last}");
        assert_eq!(last["noMessageId"], json!(1), "{last}");
        let notes = last["notes"].to_string();
        assert!(notes.contains("早期未记录消息 ID"), "{notes}");
        assert!(notes.contains("1 张"), "{notes}");
        assert_eq!(fake.count(), 4, "1 次批量 deleteMessages + 批内失败退回 3 次 deleteMessage");
        {
            let urls: Vec<String> = fake.seen.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|r| r.url.clone()).collect();
            assert!(urls[0].ends_with("/botT/deleteMessages"), "{:?}", urls);
            for u in &urls[1..] {
                assert!(u.ends_with("/botT/deleteMessage"), "{u}");
            }
        }
        assert_eq!(state.index.len(), 0, "账本要清掉，卡片回到未上传");
    }

    #[tokio::test]
    async fn post_delete_background_tg_partial_failure_keeps_failed_page() {
        let fake = Fake::new(vec![
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":false,"description":"Bad Request: message can't be deleted"}"#.to_vec(),
            }),
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":true,"result":true}"#.to_vec(),
            }),
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":false,"description":"Bad Request: message can't be deleted"}"#.to_vec(),
            }),
        ]);
        let (state, _g) = make_isolated_state("deltgpart", tg_cfg(), fake);
        let key = "d:/lib/tg_part";
        let bid = mh_core::bookid::book_id_str(key);
        raw_books(
            &state,
            vec![(
                key,
                json!({
                    "title": "TG 部分失败", "store": "main",
                    "pageFiles": {"1": "F1", "2": "F2"},
                    "pageNames": {"1": "1.jpg", "2": "2.jpg"},
                    "pageMsgIds": {"1": 201, "2": 202},
                    "pages": [], "uploadedCount": 2, "totalCount": 2
                }),
            )],
        );
        let mut body = Map::new();
        body.insert("store".into(), json!("main"));
        body.insert("ids".into(), json!([bid]));
        body.insert("background".into(), json!(true));
        let got = body_json(post_delete(State(state.clone()), axum::Json(body)).await).await;
        let id = got["taskId"].as_str().expect("taskId").to_string();
        let last = wait_job(&state, &id).await;
        assert_eq!(last["finished"], json!(true), "{last}");
        assert_eq!(last["success"], json!(false), "{last}");
        assert_eq!(last["failed"], json!(1), "{last}");
        assert_eq!(last["deleted"], json!(1), "{last}");
        assert_eq!(last["ledger"], json!(0), "{last}");
        let rec = state.index.get(key).expect("部分失败记录要留着");
        assert_eq!(rec["pageMsgIds"], json!({"2": 202}));
        assert_eq!(rec["pageFiles"], json!({"2": "F2"}));
        assert_eq!(rec["uploadedCount"], json!(1));
    }

    #[tokio::test]
    async fn post_delete_background_same_target_returns_already_running() {
        let fake = Fake::new(Vec::new());
        let (state, _g) = make_isolated_state("deldup", tg_cfg(), fake.clone());
        {
            let mut map = DEL_JOBS.lock().unwrap_or_else(|e| e.into_inner());
            map.insert(
                "cd-test-dup".to_string(),
                DelJob {
                    id: "cd-test-dup".into(),
                    store: "main".into(),
                    targets: vec!["dupbook".into()],
                    key_targets: Vec::new(),
                    finished: false,
                    success: true,
                    done: 1,
                    total: 5,
                    deleted: 0,
                    ledger: 0,
                    failed: 0,
                    messages: true,
                    no_message_id: 0,
                    notes: Vec::new(),
                    errors: Vec::new(),
                },
            );
        }
        let mut body = Map::new();
        body.insert("store".into(), json!("main"));
        body.insert("ids".into(), json!(["dupbook"]));
        body.insert("background".into(), json!(true));
        let got = body_json(post_delete(State(state), axum::Json(body)).await).await;
        assert_eq!(got["ok"], json!(true), "{got}");
        assert_eq!(got["alreadyRunning"], json!(true), "{got}");
        assert_eq!(got["taskId"], json!("cd-test-dup"), "{got}");
        assert_eq!(got["total"], json!(5), "{got}");
        assert_eq!(fake.count(), 0, "防重入：不重复起任务");
        DEL_JOBS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove("cd-test-dup");
    }

    #[test]
    fn collect_telegraph_targets_filters_telegra_ph_only_and_dedupes() {
        let rec = json!({
            "title": "旧书",
            "pages": [
                {"url": "https://telegra.ph/Book-01?x=1", "images": 2},
                {"url": "https://telegra.ph/Book-01", "images": 2},
                {"url": "https://pub.example.com/i/F1", "images": 1},
                {"url": "https://cdn.example.com/x.jpg"},
                {"url": "http://telegra.ph/Book-02#frag", "images": 1},
                {"url": "not a url"}
            ]
        });
        let recs = vec![rec.as_object().unwrap().clone()];
        let got = crate::cloudlist::collect_telegraph_targets(&recs);
        let paths: Vec<&str> = got.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(paths, vec!["Book-01", "Book-02"]);
        assert!(got.iter().all(|(_, t)| t == "旧书"));
        assert_eq!(
            crate::cloudlist::telegraph_path_from_url("https://telegra.ph/Only-Me"),
            Some("Only-Me".to_string())
        );
        assert_eq!(
            crate::cloudlist::telegraph_path_from_url("https://r2.dev/i/F1"),
            None
        );
        assert_eq!(
            crate::cloudlist::placeholder_content()[0]["children"][0]["text"],
            json!("云端图集已删除。")
        );
    }

    #[tokio::test]
    async fn telegraph_placeholder_failure_does_not_block_s3_ledger_cleanup() {
        let xml = "<ListBucketResult><IsTruncated>false</IsTruncated>\\
            <Contents><Key>mh/telegraph1/p0001.jpg</Key><Size>1</Size></Contents></ListBucketResult>"
            .to_string();
        let fake = Fake::new(vec![
            Ok(HttpResponse { status: 200, body: xml.into_bytes() }),
            Ok(HttpResponse { status: 200, body: Vec::new() }),
            Ok(HttpResponse {
                status: 200,
                body: br#"{"ok":false,"error":"PATH_ACCESS_DENIED"}"#.to_vec(),
            }),
        ]);
        let mut cfg = s3_cfg();
        cfg["telegraphToken"] = json!("TK");
        let (state, _g) = make_isolated_state("deltele", cfg, fake.clone());
        raw_books(
            &state,
            vec![(
                "cloud:/r2/telegraph1",
                json!({
                    "title": "旧页书", "store": "r2", "cloudId": "telegraph1",
                    "pageFiles": {"1": "mh/telegraph1/p0001.jpg"},
                    "pages": [{"url": "https://telegra.ph/Old-Page-01", "images": 1}]
                }),
            )],
        );
        let mut body = Map::new();
        body.insert("store".into(), json!("r2"));
        body.insert("ids".into(), json!(["telegraph1"]));
        body.insert("background".into(), json!(true));
        let got = body_json(post_delete(State(state.clone()), axum::Json(body)).await).await;
        let id = got["taskId"].as_str().expect("taskId").to_string();
        let last = wait_job(&state, &id).await;
        assert_eq!(last["finished"], json!(true), "{last}");
        assert_eq!(last["success"], json!(true), "旧页占位失败不能算对象删除失败：{last}");
        assert_eq!(last["ledger"], json!(1), "对象都删了就该清账：{last}");
        assert_eq!(last["deleted"], json!(1), "{last}");
        assert_eq!(state.index.len(), 0);
        assert!(
            last["notes"].to_string().contains("Telegraph 旧页占位更新失败"),
            "{last}"
        );
        assert_eq!(fake.count(), 3, "列桶 + 删对象 + editPage 占位");
        let req = &fake.seen.lock().unwrap_or_else(|e| e.into_inner())[2];
        assert!(req.url.ends_with("/editPage"), "{}", req.url);
        let req_body = String::from_utf8_lossy(&req.body);
        assert!(req_body.contains("path=Old-Page-01"), "{req_body}");
        assert!(req_body.contains("access_token=TK"), "{req_body}");
    }

    #[tokio::test]
    async fn post_delete_sync_partial_s3_failure_reconciles_ledger_refs() {
        let xml = "<ListBucketResult><IsTruncated>false</IsTruncated>\\
            <Contents><Key>mh/syncp/1.jpg</Key><Size>1</Size></Contents>\\
            <Contents><Key>mh/syncp/2.jpg</Key><Size>1</Size></Contents></ListBucketResult>"
            .to_string();
        let fake = Fake::new(vec![
            Ok(HttpResponse { status: 200, body: xml.into_bytes() }),
            Ok(HttpResponse { status: 200, body: Vec::new() }),
            Ok(HttpResponse { status: 500, body: b"fail".to_vec() }),
        ]);
        let (state, _g) = make_isolated_state("delsyncp", s3_cfg(), fake);
        raw_books(
            &state,
            vec![(
                "cloud:/r2/syncp",
                json!({
                    "title": "同步部分失败", "store": "r2", "cloudId": "syncp",
                    "pageFiles": {"1": "mh/syncp/1.jpg", "2": "mh/syncp/2.jpg"},
                    "pages": [{"url": "https://pub.example.com/x", "images": 2}]
                }),
            )],
        );
        let mut body = Map::new();
        body.insert("store".into(), json!("r2"));
        body.insert("ids".into(), json!(["syncp"]));
        let got = body_json(post_delete(State(state.clone()), axum::Json(body)).await).await;
        assert_eq!(got.get("ok"), Some(&json!(false)), "{got}");
        assert_eq!(got.get("deleted"), Some(&json!(1)), "{got}");
        assert_eq!(got.get("ledger"), Some(&json!(0)), "{got}");
        let rec = state.index.get("cloud:/r2/syncp").expect("记录保留");
        assert_eq!(rec["pageFiles"], json!({"2": "mh/syncp/2.jpg"}));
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

/// 列出要删的 key（按 id 列前缀）。返回 `(keys, 列不出来的错误)`。
async fn collect_delete_keys(
    driver: &dyn crate::cloud::Driver,
    prefix: &str,
    ids: &[String],
) -> (Vec<String>, Vec<String>) {
    let mut keys = Vec::new();
    let mut errors = Vec::new();
    for id in ids {
        let head = if prefix.is_empty() {
            format!("{id}/")
        } else {
            format!("{prefix}/{id}/")
        };
        match driver.list_prefix(&head, 100_000).await {
            Ok(rows) => keys.extend(rows.into_iter().map(|(k, _)| k)),
            Err(e) => errors.push(format!(
                "{}：列不出来（{}）",
                id.chars().take(12).collect::<String>(),
                e.chars().take(60).collect::<String>()
            )),
        }
    }
    (keys, errors)
}

/// 逐 key 删除；每删完一个回调 `(成功?, 已处理数)`，给后台任务报进度。
async fn delete_keys<F: FnMut(bool, usize)>(
    driver: &dyn crate::cloud::Driver,
    keys: &[String],
    mut on_each: F,
) -> (usize, Vec<String>) {
    let mut deleted = 0;
    let mut errors = Vec::new();
    for (i, key) in keys.iter().enumerate() {
        let ok = match driver.delete(key).await {
            Ok(_) => {
                deleted += 1;
                true
            }
            Err(e) => {
                errors.push(format!("{}：{}", key, e.chars().take(60).collect::<String>()));
                false
            }
        };
        on_each(ok, i + 1);
    }
    (deleted, errors)
}

async fn delete_objects(
    driver: &dyn crate::cloud::Driver,
    prefix: &str,
    ids: &[String],
    keys: &[String],
) -> (usize, Vec<String>) {
    let (deleted, errors, _) = delete_objects_tracked(driver, prefix, ids, keys).await;
    (deleted, errors)
}

/// 同 `delete_objects`，额外返回删成功的 key 集合（部分失败时用来对账本做精确剔除）。
async fn delete_objects_tracked(
    driver: &dyn crate::cloud::Driver,
    prefix: &str,
    ids: &[String],
    keys: &[String],
) -> (usize, Vec<String>, HashSet<String>) {
    let (mut all, mut errors) = collect_delete_keys(driver, prefix, ids).await;
    all.extend(keys.iter().cloned());
    let mut deleted = 0usize;
    let mut ok_keys = HashSet::new();
    for key in &all {
        match driver.delete(key).await {
            Ok(_) => {
                deleted += 1;
                ok_keys.insert(key.clone());
            }
            Err(e) => errors.push(format!(
                "{}：{}",
                key,
                trunc_chars(&e, 60)
            )),
        }
    }
    (deleted, errors, ok_keys)
}

/// 云端/账本有删改后：清云端清单缓存 + 书库扫描缓存，必要时标同步脏。
fn invalidate_after_delete(state: &Arc<AppState>, removed: usize) {
    crate::cloudlist::invalidate_cache(state);
    state.library.invalidate_all();
    state.covers.invalidate_all(state);
    if removed > 0 {
        state.sync.mark_dirty(false);
    }
}

/// 后台删除任务。前端点完立即有反馈，再轮询进度；删完顺手清缓存与书库记录。
#[derive(Clone)]
struct DelJob {
    id: String,
    store: String,
    targets: Vec<String>,
    key_targets: Vec<String>,
    finished: bool,
    success: bool,
    done: usize,
    total: usize,
    deleted: usize,
    ledger: usize,
    failed: usize,
    messages: bool,
    no_message_id: usize,
    notes: Vec<String>,
    errors: Vec<String>,
}

static DEL_JOBS: LazyLock<Mutex<HashMap<String, DelJob>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DEL_SEQ: AtomicU64 = AtomicU64::new(1);

fn del_job_json(j: &DelJob) -> Value {
    json!({
        "ok": true,
        "id": j.id,
        "store": j.store,
        "finished": j.finished,
        "success": j.success,
        "done": j.done,
        "total": j.total,
        "deleted": j.deleted,
        "ledger": j.ledger,
        "failed": j.failed,
        "messages": j.messages,
        "noMessageId": j.no_message_id,
        "notes": j.notes.iter().take(6).collect::<Vec<_>>(),
        "errors": j.errors.iter().take(6).collect::<Vec<_>>(),
    })
}

fn prune_jobs(map: &mut HashMap<String, DelJob>) {
    if map.len() <= 48 {
        return;
    }
    let finished: Vec<String> = map
        .iter()
        .filter(|(_, j)| j.finished)
        .map(|(k, _)| k.clone())
        .collect();
    for k in finished.into_iter().take(map.len().saturating_sub(32)) {
        map.remove(&k);
    }
}

fn trunc_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn with_job<F: FnOnce(&mut DelJob)>(job_id: &str, f: F) {
    let mut map = DEL_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(j) = map.get_mut(job_id) {
        f(j);
    }
}

fn find_running_job(store: &str, ids: &[String], keys: &[String]) -> Option<String> {
    let guard = DEL_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .values()
        .filter(|j| !j.finished && j.store == store)
        .find(|j| {
            j.targets.iter().any(|t| ids.iter().any(|x| x == t))
                || j.key_targets.iter().any(|t| keys.iter().any(|x| x == t))
        })
        .map(|j| j.id.clone())
}

/// `GET /api/cloud/delete/status?id=…` —— 查后台删除进度。
pub async fn get_delete_status(
    State(_state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let id = q
        .get("id")
        .or_else(|| q.get("taskId"))
        .cloned()
        .unwrap_or_default();
    let guard = DEL_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    match guard.get(&id) {
        Some(j) => axum::Json(del_job_json(j)).into_response(),
        None => axum::Json(json!({"ok": false, "error": "任务不存在或已清理"})).into_response(),
    }
}

/// 与 cloudlist::store_of 同口径：老记录没有 store 一律当 main，
/// 不能拿「当前默认库」兜底（默认库换成 r2 后会永远删不到老记录）。
async fn run_tg_delete_job(
    st: Arc<AppState>,
    job_id: String,
    drv: Arc<dyn crate::cloud::Driver>,
    cfg: Map<String, Value>,
    store: String,
    ids: Vec<String>,
) {
    let plan = collect_tg_plan(&st, &store, &ids);
    let total = (plan.all_ids.len() + plan.no_message_id).max(1);
    with_job(&job_id, |j| {
        j.total = total;
        j.messages = true;
        j.no_message_id = plan.no_message_id;
    });
    let mut errors = Vec::new();
    let mut deleted = 0usize;
    let mut failed_set: HashSet<u64> = HashSet::new();
    if !plan.all_ids.is_empty() {
        match (drv.tg_client(), drv.channel()) {
            (Some(cli), ch) if !ch.trim().is_empty() => {
                let jid = job_id.clone();
                let cb: std::sync::Arc<dyn Fn(usize, usize, usize) + Send + Sync> =
                    std::sync::Arc::new(move |d, del, f| {
                        with_job(&jid, |j| {
                            j.done = d;
                            j.deleted = del;
                            j.failed = f;
                        });
                    });
                let got = cli
                    .delete_messages_progress(ch, &plan.all_ids, 200, Some(cb))
                    .await;
                deleted = got.deleted;
                failed_set.extend(got.failed_ids.iter().copied());
                errors.extend(got.errors);
                if got.failed_ids.len() > 10 || !errors.is_empty() {
                    // 网络/批量失败作废代理探测缓存，下次重试重新选路
                    crate::cloud::proxy::invalidate();
                }
            }
            (_, ch) if ch.trim().is_empty() => {
                errors.push("库没填频道 ID，删不了频道消息".to_string());
                failed_set.extend(plan.all_ids.iter().copied());
            }
            _ => {
                errors.push("这个库不支持 Telegram 消息删除".to_string());
                failed_set.extend(plan.all_ids.iter().copied());
            }
        }
    }
    let succeeded: HashSet<u64> = plan
        .all_ids
        .iter()
        .filter(|id| !failed_set.contains(id))
        .copied()
        .collect();
    let err_n = errors.len();
    with_job(&job_id, |j| {
        j.done = plan.all_ids.len();
        j.deleted = deleted;
        j.failed = err_n;
    });
    if failed_set.len() > errors.len() {
        errors.push(format!("共 {} 条消息未删成（已保留记录可重试）", failed_set.len()));
    }
    let (removed, changed, recs, mut ledger_errors) =
        reconcile_tg_ledger(&st, &store, &ids, &plan, &succeeded);
    errors.append(&mut ledger_errors);
    let mut notes = update_telegraph_placeholders(
        &st,
        &cfg,
        &collect_telegraph_targets(&recs),
    )
    .await;
    if plan.no_message_id > 0 {
        notes.insert(
            0,
            format!(
                "已删新图消息 {} 张；早期未记录消息 ID 的 {} 张原图保留在频道中",
                deleted, plan.no_message_id
            ),
        );
    } else if deleted > 0 {
        notes.insert(0, format!("已删新图消息 {} 张", deleted));
    }
    let fail_n = failed_set.len().max(errors.len());
    invalidate_after_delete(&st, removed + changed);
    finish_job(
        &job_id,
        FinishArgs {
            total,
            done: total,
            deleted,
            ledger: removed,
            failed: fail_n,
            messages: true,
            no_message_id: plan.no_message_id,
            errors,
            notes,
        },
    );
}

async fn run_ledger_only_job(
    st: Arc<AppState>,
    job_id: String,
    cfg: Map<String, Value>,
    want: String,
    ids: Vec<String>,
    keys: Vec<String>,
) {
    let total = ids.len().max(keys.len()).max(1);
    let mut removed = 0usize;
    let mut errors = Vec::new();
    let mut notes = Vec::new();
    if !ids.is_empty() {
        let r = remove_ledger_records(&st, &want, &ids);
        removed = r.removed;
        errors = r.errors;
        let targets = collect_telegraph_targets(&r.records);
        notes = update_telegraph_placeholders(&st, &cfg, &targets).await;
    }
    invalidate_after_delete(&st, removed);
    finish_job(
        &job_id,
        FinishArgs {
            total,
            done: total,
            deleted: 0,
            ledger: removed,
            failed: errors.len(),
            messages: false,
            no_message_id: 0,
            errors,
            notes,
        },
    );
}

async fn run_s3_delete_job(
    st: Arc<AppState>,
    job_id: String,
    drv: Arc<dyn crate::cloud::Driver>,
    cfg: Map<String, Value>,
    want: String,
    prefix: String,
    ids: Vec<String>,
    keys: Vec<String>,
    can_delete: bool,
) {
    let mut errors = Vec::new();
    let mut all_keys: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for id in &ids {
        match list_book_keys(drv.as_ref(), &prefix, id).await {
            Ok(ks) => {
                for k in ks {
                    if seen.insert(k.clone()) {
                        all_keys.push(k);
                    }
                }
            }
            Err(e) => errors.push(format!(
                "{}：列不出来（{}）",
                trunc_chars(id, 12),
                trunc_chars(&e, 60)
            )),
        }
    }
    for k in &keys {
        if seen.insert(k.clone()) {
            all_keys.push(k.clone());
        }
    }
    let mut total = all_keys.len() + errors.len();
    if total == 0 {
        total = 1;
    }
    let mut done = errors.len().min(total);
    with_job(&job_id, |j| {
        j.total = total;
        j.done = done;
        j.messages = can_delete;
    });
    let mut deleted = 0usize;
    let mut ok_keys: HashSet<String> = HashSet::new();
    for key in &all_keys {
        match drv.delete(key).await {
            Ok(_) => {
                deleted += 1;
                ok_keys.insert(key.clone());
            }
            Err(e) => errors.push(format!("{}：{}", key, trunc_chars(&e, 60))),
        }
        done += 1;
        let err_n = errors.len();
        with_job(&job_id, |j| {
            j.done = done;
            j.deleted = deleted;
            j.failed = err_n;
        });
    }
    let all_ok = errors.is_empty();
    let (removed, changed, recs, mut ledger_errors) =
        reconcile_s3_ledger(&st, &want, &ids, &ok_keys, all_ok);
    errors.append(&mut ledger_errors);
    let notes = update_telegraph_placeholders(&st, &cfg, &collect_telegraph_targets(&recs)).await;
    invalidate_after_delete(&st, removed + changed);
    if done == 0 {
        done = total;
    }
    finish_job(
        &job_id,
        FinishArgs {
            total,
            done,
            deleted,
            ledger: removed,
            failed: errors.len(),
            messages: can_delete,
            no_message_id: 0,
            errors,
            notes,
        },
    );
}

/// 列一本（id）前缀下的所有对象 key。
async fn list_book_keys(
    driver: &dyn crate::cloud::Driver,
    prefix: &str,
    id: &str,
) -> Result<Vec<String>, String> {
    let head = if prefix.is_empty() {
        format!("{id}/")
    } else {
        format!("{prefix}/{id}/")
    };
    driver
        .list_prefix(&head, 100_000)
        .await
        .map(|rows| rows.into_iter().map(|(k, _)| k).collect())
}

/// `POST /api/cloud/delete  {store, ids?, keys?, background?}` —— 从云端删书。
///
/// 两条边界必须照实说（不许假成功）：
/// - **本机文件一个都不动**；
/// - 后台任务按库类型分派：S3 删对象，Telegram 真调 Bot API `deleteMessage`
///   删频道图（早期没有记 message_id 的旧图删不掉，如实写进 notes）。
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
    let is_tg = drv.provider() == "telegram";
    let background = body
        .get("background")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if background {
        if let Some(task_id) = find_running_job(&want, &ids, &keys) {
            let (done, total) = {
                let guard = DEL_JOBS.lock().unwrap_or_else(|e| e.into_inner());
                guard
                    .get(&task_id)
                    .map(|j| (j.done, j.total))
                    .unwrap_or((0, 0))
            };
            return axum::Json(json!({
                "ok": true,
                "background": true,
                "taskId": task_id,
                "store": want,
                "done": done,
                "total": total,
                "alreadyRunning": true,
            }))
            .into_response();
        }
        let id = spawn_delete_job(
            Arc::clone(&state),
            cfg.clone(),
            want.clone(),
            prefix.clone(),
            ids.clone(),
            keys.clone(),
            is_tg,
            can_delete,
        );
        return axum::Json(json!({
            "ok": true,
            "background": true,
            "taskId": id,
            "store": want,
            "total": 0,
        }))
        .into_response();
    }
    let (deleted, mut errors, ok_keys) = if can_delete {
        delete_objects_tracked(drv.as_ref(), &prefix, &ids, &keys).await
    } else {
        (0, Vec::new(), HashSet::new())
    };
    let removed_changed_notes = sync_delete_cleanup(
        &state, &cfg, &want, &ids, can_delete, ok_keys, &mut errors,
    )
    .await;
    let (removed, changed, notes) = removed_changed_notes;
    invalidate_after_delete(&state, removed + changed);
    axum::Json(json!({
        "ok": errors.is_empty(),
        "deleted": deleted,
        "ledger": removed,
        "messages": can_delete,
        "notes": notes,
        "errors": errors.into_iter().take(6).collect::<Vec<_>>(),
    }))
    .into_response()
}

/// 同步删除收尾：全部成功清整条账本；部分失败只做精确剔除并保留残留记录。
async fn sync_delete_cleanup(
    state: &Arc<AppState>,
    cfg: &Map<String, Value>,
    want: &str,
    ids: &[String],
    can_delete: bool,
    ok_keys: HashSet<String>,
    errors: &mut Vec<String>,
) -> (usize, usize, Vec<String>) {
    let mut removed = 0usize;
    let mut changed = 0usize;
    let mut records = Vec::new();
    if !ids.is_empty() {
        if !can_delete || errors.is_empty() {
            let r = remove_ledger_records(state, want, ids);
            errors.extend(r.errors);
            removed = r.removed;
            records = r.records;
        } else {
            let (rm, ch, recs, mut lerr) =
                reconcile_s3_ledger(state, want, ids, &ok_keys, false);
            removed = rm;
            changed = ch;
            errors.append(&mut lerr);
            records = recs;
        }
    }
    let notes = update_telegraph_placeholders(
        state,
        cfg,
        &collect_telegraph_targets(&records),
    )
    .await;
    (removed, changed, notes)
}

/// 建后台删除任务并 spawn；返回 taskId。逻辑独立出来，避免 post_delete 超长。
fn spawn_delete_job(
    st: Arc<AppState>,
    cfg: Map<String, Value>,
    want: String,
    prefix: String,
    ids: Vec<String>,
    keys: Vec<String>,
    is_tg: bool,
    can_delete: bool,
) -> String {
    let id = format!("cd{}", DEL_SEQ.fetch_add(1, Ordering::Relaxed));
    {
        let mut map = DEL_JOBS.lock().unwrap_or_else(|e| e.into_inner());
        prune_jobs(&mut map);
        map.insert(
            id.clone(),
            DelJob {
                id: id.clone(),
                store: want.clone(),
                targets: ids.clone(),
                key_targets: keys.clone(),
                finished: false,
                success: true,
                done: 0,
                total: 0,
                deleted: 0,
                ledger: 0,
                failed: 0,
                messages: can_delete || is_tg,
                no_message_id: 0,
                notes: Vec::new(),
                errors: Vec::new(),
            },
        );
    }
    let job_id = id.clone();
    tokio::spawn(async move {
        let drv2 = match st.cloud.driver(&cfg, &want).await {
            Ok(d) => d,
            Err(e) => {
                finish_job(
                    &job_id,
                    FinishArgs {
                        total: 1,
                        done: 1,
                        failed: 1,
                        messages: can_delete || is_tg,
                        errors: vec![e],
                        ..FinishArgs::default()
                    },
                );
                return;
            }
        };
        if is_tg || drv2.provider() == "telegram" {
            run_tg_delete_job(st.clone(), job_id.clone(), drv2, cfg.clone(), want.clone(), ids.clone())
                .await;
            return;
        }
        if !drv2.supports_delete() {
            run_ledger_only_job(st, job_id, cfg, want, ids, keys).await;
            return;
        }
        run_s3_delete_job(st, job_id, drv2, cfg, want, prefix, ids, keys, can_delete).await;
    });
    id
}

#[derive(Default)]
struct FinishArgs {
    total: usize,
    done: usize,
    deleted: usize,
    ledger: usize,
    failed: usize,
    messages: bool,
    no_message_id: usize,
    errors: Vec<String>,
    notes: Vec<String>,
}

/// 把后台任务收尾写进表：`done` 是已处理数，`success` 只在完全没有错误时为 true。
fn finish_job(job_id: &str, a: FinishArgs) {
    let mut map = DEL_JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(j) = map.get_mut(job_id) {
        j.finished = true;
        j.success = a.errors.is_empty();
        j.total = a.total;
        j.done = a.done;
        j.deleted = a.deleted;
        j.ledger = a.ledger;
        j.failed = a.failed.max(if a.errors.is_empty() { 0 } else { 1 });
        j.messages = a.messages;
        j.no_message_id = a.no_message_id;
        j.errors = a.errors;
        j.notes = a.notes;
    }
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
