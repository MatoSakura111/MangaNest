use super::*;

#[cfg(test)]
mod e2e_tests {
    use super::*;
    use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, Transport};
    use crate::host::NullHost;
    use std::collections::HashMap;
    use std::sync::Mutex;

    struct Fake {
        seen: Mutex<Vec<String>>,
    }

    impl Transport for Fake {
        fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).push(req.url);
            Box::pin(async {
                Ok(HttpResponse {
                    status: 200,
                    body: vec![0xff, 0xd8, 0xff, 0x11, 0x22],
                })
            })
        }
    }

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mh-cloudimg-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = serde_json::json!({
            "stores": [{"key": "cloud", "provider": "s3",
                        "endpoint": "https://acc.r2.cloudflarestorage.com",
                        "bucket": "b", "accessKey": "a".repeat(32), "secretKey": "s",
                        "publicBase": "https://pub.example.com", "prefix": "mh"}],
            "defaultStore": "cloud"
        });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        dir
    }

    async fn call(state: Arc<AppState>, store: &str, obj: &str, thumb: bool) -> (u16, Vec<u8>) {
        let mut q = HashMap::new();
        if thumb {
            q.insert("t".to_string(), "1".to_string());
        }
        let resp = get_img(
            axum::extract::State(state),
            AxPath((store.to_string(), obj.to_string())),
            Query(q),
        )
        .await;
        let status = resp.status().as_u16();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec();
        (status, body)
    }

    #[tokio::test]
    async fn second_request_is_served_from_disk_without_network() {
        let dir = temp("cache");
        let fake = Arc::new(Fake { seen: Mutex::new(Vec::new()) });
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            crate::cloud::Hub::with_transport(fake.clone()));
        let (st, body) = call(state.clone(), "cloud", "mh/1/p0001.jpg", false).await;
        assert_eq!(st, 200);
        assert_eq!(body, vec![0xff, 0xd8, 0xff, 0x11, 0x22]);
        assert_eq!(fake.seen.lock().unwrap().len(), 1);
        let (st2, body2) = call(state.clone(), "cloud", "mh/1/p0001.jpg", false).await;
        assert_eq!(st2, 200);
        assert_eq!(body2, body);
        assert_eq!(fake.seen.lock().unwrap().len(), 1, "第二次必须磁盘直读");
        // 原始图与缩略图是两份缓存
        let (st3, _) = call(state, "cloud", "mh/1/p0001.jpg", true).await;
        assert_eq!(st3, 200);
        assert_eq!(fake.seen.lock().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn traversal_is_rejected_before_any_request() {
        let dir = temp("bad");
        let fake = Arc::new(Fake { seen: Mutex::new(Vec::new()) });
        let state = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            crate::cloud::Hub::with_transport(fake.clone()));
        let (st, _) = call(state, "cloud", "mh/../secret", false).await;
        assert_eq!(st, 400);
        assert!(fake.seen.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod thumb_tests {
    use super::*;
    use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, Transport};
    use crate::host::NullHost;
    use std::collections::HashMap;
    use std::sync::Mutex;

    struct PackFake {
        zip: Vec<u8>,
        seen: Mutex<Vec<String>>,
    }

    impl Transport for PackFake {
        fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).push(req.url.clone());
            let zip = self.zip.clone();
            Box::pin(async move {
                let body = if req.url.contains("list-type=2") {
                    br#"<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>"#.to_vec()
                } else {
                    zip
                };
                Ok(HttpResponse { status: 200, body })
            })
        }
    }

    fn png() -> Vec<u8> {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
            .unwrap()
    }

    fn setup(tag: &str, with_ledger: bool) -> (PathBuf, Arc<PackFake>, Arc<AppState>, Vec<u8>) {
        let dir = std::env::temp_dir().join(format!(
            "mh-packthumb-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("1.png"), png()).unwrap();
        let zip_path = dir.join("book.zip");
        mh_core::media::zip_dir(&dir.join("src"), &zip_path).unwrap();
        let zip = std::fs::read(&zip_path).unwrap();
        let cfg = serde_json::json!({
            "stores": [{"key": "cloud", "provider": "s3",
                        "endpoint": "https://acc.r2.cloudflarestorage.com",
                        "bucket": "b", "accessKey": "a".repeat(32), "secretKey": "s",
                        "publicBase": "https://pub.example.com", "prefix": "mh"}],
            "defaultStore": "cloud"
        });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Arc::new(PackFake { zip: zip.clone(), seen: Mutex::new(Vec::new()) });
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            crate::cloud::Hub::with_transport(fake.clone()));
        if with_ledger {
            let mut rec = serde_json::Map::new();
            rec.insert("path".into(), serde_json::json!("cloud:/cloud/999"));
            rec.insert("cloudId".into(), serde_json::json!("999"));
            rec.insert("store".into(), serde_json::json!("cloud"));
            rec.insert("fileId".into(), serde_json::json!("mh/999/book.zip"));
            rec.insert("kind".into(), serde_json::json!("zip"));
            rec.insert("size".into(), serde_json::json!(zip.len()));
            st.index.put("cloud:/cloud/999", rec).unwrap();
        }
        (dir, fake, st, zip)
    }

    async fn call_thumb(state: Arc<AppState>) -> (u16, Vec<u8>) {
        let mut q = HashMap::new();
        q.insert("store".to_string(), "cloud".to_string());
        q.insert("id".to_string(), "999".to_string());
        let resp = get_cloud_thumb(axum::extract::State(state), Query(q)).await;
        let status = resp.status().as_u16();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap().to_vec();
        (status, body)
    }

    #[tokio::test]
    async fn renders_first_zip_image_and_caches_it() {
        let (dir, fake, st, _zip) = setup("ok", true);
        let (status, body) = call_thumb(st.clone()).await;
        assert_eq!(status, 200, "{:?}", String::from_utf8_lossy(&body));
        assert!(body.starts_with(&[0xff, 0xd8, 0xff]), "必须是 JPEG");
        assert_eq!(fake.seen.lock().unwrap().len(), 1, "只取一次整包");
        let (status2, body2) = call_thumb(st).await;
        assert_eq!(status2, 200);
        assert_eq!(body2, body);
        assert_eq!(fake.seen.lock().unwrap().len(), 1, "第二次读缓存");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn missing_pack_is_404_not_a_blank_cover() {
        let (dir, _fake, st, _zip) = setup("none", false);
        let (status, body) = call_thumb(st).await;
        assert_eq!(status, 404);
        assert!(String::from_utf8_lossy(&body).contains("没有整包对象"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cloud_thumb_route_is_registered() {
        // 路由拼错时前端只会看到 404，这里钉一下模板
        let app_src = include_str!("../lib.rs");
        assert!(app_src.contains(r#".route("/api/cloud/thumb""#));
    }
}

#[cfg(test)]
mod perf_tests {
    use super::*;
    use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, Transport};
    use crate::host::NullHost;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    struct SlowFake {
        hits: AtomicUsize,
        seen: Mutex<Vec<String>>,
    }

    impl Transport for SlowFake {
        fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
            self.hits.fetch_add(1, Ordering::SeqCst);
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).push(req.url);
            Box::pin(async {
                tokio::time::sleep(std::time::Duration::from_millis(80)).await;
                Ok(HttpResponse {
                    status: 200,
                    body: vec![0xff, 0xd8, 0xff, 9, 9],
                })
            })
        }
    }

    fn state(tag: &str, fake: Arc<SlowFake>) -> (PathBuf, Arc<AppState>) {
        let dir = std::env::temp_dir().join(format!(
            "mh-cloudperf-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = serde_json::json!({
            "stores": [{"key": "cloud", "provider": "s3",
                        "endpoint": "https://acc.r2.cloudflarestorage.com",
                        "bucket": "b", "accessKey": "a".repeat(32), "secretKey": "s",
                        "publicBase": "https://pub.example.com", "prefix": "mh"}],
            "defaultStore": "cloud"
        });
        std::fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let st = AppState::with_cloud(
            PathBuf::from("web"),
            dir.clone(),
            Arc::new(NullHost),
            crate::cloud::Hub::with_transport(fake));
        (dir, st)
    }

    async fn one(state: Arc<AppState>) {
        let mut q = HashMap::new();
        q.insert("t".to_string(), "1".to_string());
        let resp = get_img(
            axum::extract::State(state),
            AxPath(("cloud".to_string(), "mh/1/p1.jpg".to_string())),
            Query(q),
        )
        .await;
        assert_eq!(resp.status().as_u16(), 200);
    }

    #[tokio::test]
    async fn concurrent_requests_for_one_image_hit_network_once() {
        let fake = Arc::new(SlowFake { hits: AtomicUsize::new(0), seen: Mutex::new(Vec::new()) });
        let (dir, st) = state("coalesce", fake.clone());
        tokio::join!(one(st.clone()), one(st.clone()), one(st.clone()));
        assert_eq!(fake.hits.load(Ordering::SeqCst), 1, "三张并发只该出一次网");
        // 三个都拿到了内容
        // 只断言**我们这张图**的 key 被清掉：并发表是进程级静态，别的测试也在用。
        let key = dir
            .join("imgcache")
            .join(cache_key("cloud", "mh/1/p1.jpg", true))
            .to_string_lossy()
            .to_string();
        assert!(
            !inflight()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(&key),
            "并发表不能留垃圾（每张图一个 key，看书久了会涨到几万条）"
        );
        let cached = std::fs::read_dir(dir.join("imgcache"))
            .unwrap()
            .filter_map(|e| e.ok())
            .count();
        assert_eq!(cached, 1, "只落一个缓存文件");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_removes_old_files_until_under_90_percent() {
        let dir = std::env::temp_dir().join(format!("mh-lru-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..5 {
            std::fs::write(dir.join(format!("f{i}")), vec![0u8; 100]).unwrap();
            // 让 mtime 有先后（Windows 的 mtime 精度足够区分这几毫秒）
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let left = prune_to(&dir, 250);
        assert!(left <= 225, "应当删到 90% 以下，实际 {left}");
        assert!(left < 500);
        let n = std::fs::read_dir(&dir).unwrap().count();
        assert!(n <= 3, "5 个 100 字节的文件在 250 上限下最多留 2~3 个，实际 {n}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

