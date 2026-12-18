use super::*;

#[cfg(test)]
mod e2e_tests {
    use super::*;
    use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, Transport};
    use crate::host::NullHost;
    use std::path::PathBuf;
    use std::sync::Mutex;

    /// 按 URL 路由的假传输：列目录 / 清单 / 取对象各回各的。
    struct Router {
        seen: Mutex<Vec<HttpRequest>>,
    }

    impl Router {
        fn new() -> Arc<Self> {
            Arc::new(Self { seen: Mutex::new(Vec::new()) })
        }
        fn urls(&self) -> Vec<String> {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|r| r.url.clone()).collect()
        }
        fn count(&self) -> usize {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).len()
        }
    }

    fn list_xml(only_111: bool) -> Vec<u8> {
        let rows = if only_111 {
            r#"<Contents><Key>mh/111/p0001.jpg</Key><Size>10</Size></Contents>
               <Contents><Key>mh/111/p0002.jpg</Key><Size>20</Size></Contents>
               <Contents><Key>mh/111/mh.json</Key><Size>40</Size></Contents>"#
        } else {
            r#"<Contents><Key>mh/111/p0001.jpg</Key><Size>10</Size></Contents>
               <Contents><Key>mh/111/p0002.jpg</Key><Size>20</Size></Contents>
               <Contents><Key>mh/111/mh.json</Key><Size>40</Size></Contents>
               <Contents><Key>mh/222/book.zip</Key><Size>99</Size></Contents>
               <Contents><Key>loose.jpg</Key><Size>7</Size></Contents>"#
        };
        format!(
            r#"<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>{rows}</ListBucketResult>"#
        )
        .into_bytes()
    }

    impl Transport for Router {
        fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).push(req.clone());
            Box::pin(async move {
                let body = if req.url.contains("list-type=2") {
                    list_xml(req.url.contains("prefix=mh%2F111"))
                } else if req.url.ends_with("111/mh.json") {
                    r#"{"v":1,"title":"书111","pages":2}"#.as_bytes().to_vec()
                } else if req.url.ends_with("222/mh.json") {
                    r#"{"v":1,"title":"整包书","pages":12}"#.as_bytes().to_vec()
                } else if req.method == "PUT" || req.method == "DELETE" {
                    Vec::new()
                } else {
                    b"IMAGEBYTES".to_vec()
                };
                Ok(HttpResponse { status: 200, body })
            })
        }
    }

    fn temp(tag: &str, cfg: Value) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mh-cloudlist-{tag}-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        dir
    }

    fn cfg() -> Value {
        json!({
            "stores": [{"key": "cloud", "label": "R2", "provider": "s3",
                        "endpoint": "https://acc.r2.cloudflarestorage.com",
                        "region": "auto", "bucket": "b",
                        "accessKey": "a".repeat(32), "secretKey": "s",
                        "publicBase": "https://pub.example.com", "prefix": "mh"}],
            "defaultStore": "cloud"
        })
    }

    fn state(dir: &PathBuf, tr: Arc<Router>) -> Arc<AppState> {
        AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            cloud::Hub::with_transport(tr),)
    }

    #[tokio::test]
    async fn collect_lists_bucket_and_fills_thumbs_and_metas() {
        let dir = temp("collect", cfg());
        let tr = Router::new();
        let st = state(&dir, tr.clone());
        let got = collect(&st, true).await;
        assert_eq!(got["ok"], json!(true), "{got}");
        let store = &got["stores"][0];
        assert_eq!(store["state"], "ok", "{store}");
        assert_eq!(store["objects"], 5);
        assert_eq!(store["unverified"], json!(false));
        let books = store["books"].as_array().unwrap();
        assert_eq!(books.len(), 2);
        // 整包书的页数来自 mh.json（不许写成「1 张」）
        let b222 = books.iter().find(|b| b["id"] == "222").unwrap();
        assert_eq!(b222["pages"], 12, "{b222}");
        // 整包书没有逐页对象 → 指向现取接口（cloudimg 会解首图并缓存）
        assert_eq!(
            b222["thumb"],
            "/api/cloud/thumb?store=cloud&id=222",
            "整包封面要给现取地址，不能是空串"
        );
        let b111 = books.iter().find(|b| b["id"] == "111").unwrap();
        assert_eq!(b111["pages"], 2);
        assert_eq!(b111["bytes"], 30, "mh.json 不算书的大小");
        assert_eq!(b111["title"], "书111");
        assert!(b111["thumb"].as_str().unwrap().starts_with("/api/cloud/img/cloud/mh/111/p0001.jpg?t=1"));
        // 缓存写过了：第二次不带 fresh 应当 0 网络
        let before = tr.count();
        let cached = collect(&st, false).await;
        assert_eq!(tr.count(), before, "6 小时内的清单不该再列一次桶");
        assert!(cached["cache_age"].is_u64());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn audit_finds_books_junk_and_missing() {
        let dir = temp("audit", cfg());
        let tr = Router::new();
        let st = state(&dir, tr);
        let got = audit(&st, "cloud").await;
        assert_eq!(got["ok"], json!(true), "{got}");
        assert_eq!(got["counts"]["inBucket"], 2);
        assert_eq!(got["counts"]["notInLedger"], 2);
        assert!(got["counts"]["junk"].as_u64().unwrap() >= 1, "散对象要进 junk");
        let junk = got["junk"].as_array().unwrap();
        assert!(junk.iter().any(|j| j["key"] == "loose.jpg"), "{junk:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn import_writes_virtual_ledger_record_without_downloading() {
        let dir = temp("import", cfg());
        let tr = Router::new();
        let st = state(&dir, tr.clone());
        let got = import(&st, "cloud", &["111".to_string(), "999".to_string()]).await;
        assert_eq!(got["imported"], 1, "{got}");
        let skipped = got["skipped"].as_array().unwrap();
        assert!(skipped.iter().any(|s| s["id"] == "999"));
        let rec = st.index.get("cloud:/cloud/111").expect("虚拟路径记录");
        assert_eq!(rec["title"], "书111");
        assert_eq!(rec["cloudId"], "111");
        assert_eq!(rec["store"], "cloud");
        assert_eq!(rec["pageFiles"]["2"], "mh/111/p0002.jpg");
        assert_eq!(rec["totalCount"], 2);
        assert_eq!(rec["mode"], "pages");
        // 只列了一次桶 + 取了清单，没有下载任何图
        assert!(!tr.urls().iter().any(|u| u.contains("p0001.jpg")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn delete_removes_objects_and_the_imported_ledger_record() {
        let dir = temp("delete", cfg());
        let tr = Router::new();
        let st = state(&dir, tr.clone());
        let _ = import(&st, "cloud", &["111".to_string()]).await;
        assert!(st.index.get("cloud:/cloud/111").is_some());
        let body = json!({"store": "cloud", "ids": ["111"]});
        let resp = crate::cloud_api::post_delete(
            axum::extract::State(st.clone()),
            axum::Json(body.as_object().cloned().unwrap()),
        )
        .await;
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        let got: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(got["ok"], json!(true), "{got}");
        assert_eq!(got["messages"], json!(true), "S3 删得掉");
        assert_eq!(got["deleted"], 3, "两张图 + mh.json");
        assert_eq!(got["ledger"], 1);
        assert!(st.index.get("cloud:/cloud/111").is_none(), "账本也要清（靠 cloudId 对上）");
        assert!(tr.urls().iter().filter(|u| u.contains("mh%2F111%2F")).count() >= 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

