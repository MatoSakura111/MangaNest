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


#[cfg(test)]
mod unit_tests {
use super::*;

#[test]
fn groups_pages_and_packs() {
    let items = vec![
        ("mh/111/p0002.jpg".to_string(), 20),
        ("mh/111/p0001.jpg".to_string(), 10),
        ("mh/111/p0002.jpg".to_string(), 20),
        ("mh/111/book.tar.gz".to_string(), 99),
        ("mh/111/mh.json".to_string(), 5),
        ("mh/222/p0001.jpg".to_string(), 7),
        ("loose.jpg".to_string(), 1),
    ];
    let g = group_objects(&items, "mh");
    assert_eq!(g.len(), 2);
    let a = &g["111"];
    assert_eq!(a.pages.len(), 2);
    assert_eq!(a.first, "mh/111/p0001.jpg");
    assert_eq!(a.pack, "mh/111/book.tar.gz", "复合后缀也要认出整包");
    assert_eq!(a.bytes, 20 + 10 + 99, "mh.json 不计入书的大小");
    assert_eq!(g["222"].pages.len(), 1);
}

#[test]
fn duplicate_keys_count_once() {
    let items = vec![
        ("mh/1/p0001.jpg".to_string(), 10),
        ("mh/1/p0001.jpg".to_string(), 10),
    ];
    let g = group_objects(&items, "mh");
    assert_eq!(g["1"].pages.len(), 1);
    assert_eq!(g["1"].bytes, 10);
}

#[test]
fn page_number_rules() {
    assert_eq!(page_no("p0007.jpg"), 7);
    assert_eq!(page_no("P12.PNG"), 12);
    assert_eq!(page_no("cover.jpg"), 0);
    assert_eq!(page_no("p.jpg"), 0);
    assert_eq!(page_no("p12a.jpg"), 0);
}

#[test]
fn split_object_shape() {
    assert_eq!(
        split_obj("mh/123/p0001.jpg", "mh"),
        ("123".to_string(), "p0001.jpg".to_string())
    );
    assert_eq!(split_obj("mh/123/x/y.jpg", "mh"), (String::new(), String::new()));
    assert_eq!(split_obj("other/123/p.jpg", "mh"), (String::new(), String::new()));
    assert_eq!(
        split_obj("123/p.jpg", ""),
        ("123".to_string(), "p.jpg".to_string())
    );
}

#[test]
fn split_archive_path_counts_as_local() {
    let dir = std::env::temp_dir().join(format!("mh-cloudlist-split-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let zip = dir.join("book.zip");
    std::fs::write(&zip, b"PK\x05\x06").unwrap();
    let split = format!("{}#002_第2話", zip.to_string_lossy());
    assert!(local_exists(&split), "宿主 zip 在盘上，分话书应算本地已有");
    let gone = format!("{}#001", dir.join("missing.zip").to_string_lossy());
    assert!(!local_exists(&gone), "宿主 zip 不在了就不算本地已有");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn entries_sort_missing_first_then_title() {
    let local = HashMap::new();
    let mut v = vec![
        entry("1", None, &local, 1, 0, "", "remote", false, None),
        entry("2", None, &local, 1, 0, "", "remote", false, None),
    ];
    v[0]["inLib"] = json!(true);
    v[0]["title"] = json!("B");
    v[1]["inLib"] = json!(false);
    v[1]["title"] = json!("A");
    sort_books(&mut v);
    assert_eq!(v[0]["title"], "A", "本机没有的排前面");
}

#[test]
fn relay_url_encodes_every_segment() {
    let u = object_url("r2", "mh/123/p0001.jpg", true);
    assert_eq!(u, "/api/cloud/img/r2/mh/123/p0001.jpg?t=1");
    let u2 = object_url("r2", "mh/书 1/p 1.jpg", false);
    assert!(u2.contains("%E4%B9%A6%201"), "{u2}");
}

#[test]
fn pack_books_get_a_thumb_endpoint_not_an_empty_string() {
    assert_eq!(
        pack_thumb_url("r2", "123"),
        "/api/cloud/thumb?store=r2&id=123"
    );
    let u = pack_thumb_url("r 2", "书 1");
    assert!(u.contains("store=r%202"), "{u}");
    assert!(u.contains("id=%E4%B9%A6%201"), "{u}");
}

#[test]
fn legacy_lists_only_unmigrated_pages() {
    let mut rec = Map::new();
    rec.insert("title".into(), json!("老书"));
    rec.insert(
        "pages".into(),
        json!([{"url": "https://telegra.ph/X", "images": 5}]),
    );
    let mut have = Map::new();
    have.insert("pageFiles".into(), json!({"1": "F"}));
    let led = Ledger {
        by_id: [("1".to_string(), rec), ("2".to_string(), have)]
            .into_iter()
            .collect(),
        aliases: HashMap::new(),
    };
    let local = HashMap::new();
    let got = legacy_pages(&led, &local);
    assert_eq!(got.len(), 1, "已有引用的不算 legacy");
    assert_eq!(got[0]["pages"], 5);
}

#[test]
fn ledger_build_uses_pairs_key_when_path_field_missing() {
    let dir = std::env::temp_dir().join(format!("mh-cloudlist-ledger-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let idx = mh_core::index::Index::new(&dir);
    let mut books = Map::new();
    books.insert(
        "f:/lib/book".to_string(),
        json!({
            "title": "上传书",
            "store": "main",
            "pageFiles": {"1": "F1"},
            "totalCount": 1
        }),
    );
    idx.replace_books(books).unwrap();
    let led = Ledger::build(&idx);
    let bid = book_id_str("f:/lib/book");
    assert!(led.rec(&bid).is_some(), "没有 path 字段也要按 pairs 键建立映射");
    assert_eq!(led.uniq().len(), 1);
    let rec = led.rec(&bid).unwrap();
    assert_eq!(store_of(rec), "main");
    let _ = std::fs::remove_dir_all(&dir);
}
}
