use super::*;

pub(crate) async fn pack(
    state: &Arc<AppState>,
    q: &Arc<Queue>,
    idx: u64,
    item: &Item,
    drv: Arc<dyn Driver>,
    root_override: Option<&Path>,
    mv: bool,
) -> Outcome {
    let src = item.path.clone();
    // `src` 是"记在谁名下"，`root` 才是"从哪读"：搬家时整包可能刚从源库取回到 tmp
    let root = match root_override {
        Some(r) => r.to_string_lossy().to_string(),
        None => src.split('#').next().unwrap_or(&src).to_string(),
    };
    let root_p = Path::new(&root);
    if !root_p.exists() {
        return fail(q, idx, format!("本地文件不在了：{root}"));
    }
    let mut tmp: Option<PathBuf> = None;
    let mut total = 1usize;
    let send: PathBuf = if root_p.is_dir() {
        let dir = state.data_dir.join("tmp");
        let _ = std::fs::create_dir_all(&dir);
        let dest = dir.join(format!("up_{}.zip", book_id_str(&src)));
        match media::zip_dir(root_p, &dest) {
            Ok(n) => {
                total = n.max(1);
                tmp = Some(dest.clone());
                dest
            }
            Err(e) => return fail(q, idx, format!("打包失败：{e}")),
        }
    } else {
        if root.to_lowercase().ends_with(".pdf") {
            total = media::pdf_pages(root_p).max(1);
        }
        root_p.to_path_buf()
    };
    q.update(idx, |it| {
        it.stage = "上传整包".into();
        it.count = total;
    });
    q.set_current(&format!("{} · 上传整包", item.name));
    let got = drv.put_pack(&send, &book_id_str(&src), &item.title).await;
    if let Some(p) = &tmp {
        let _ = std::fs::remove_file(p);
    }
    let got = match got {
        Ok(g) => g,
        Err(e) => return fail(q, idx, format!("整包上传失败：{e}")),
    };

    let mut rec = Map::new();
    rec.insert("title".into(), json!(item.title));
    rec.insert("fileId".into(), json!(got.file_id));
    rec.insert("size".into(), json!(got.size));
    rec.insert("channel".into(), json!(drv.channel()));
    rec.insert("store".into(), json!(drv.key()));
    rec.insert("kind".into(), json!(got.kind));
    rec.insert("mode".into(), json!("pack"));
    rec.insert("pages".into(), json!([]));
    rec.insert("uploadedCount".into(), json!(1));
    rec.insert("totalCount".into(), json!(total));
    if mv {
        // 搬家收尾：上一次没搬完留下的进度副本必须清掉（null = 删键）
        rec.insert("moveFiles".into(), Value::Null);
        rec.insert("moveNames".into(), Value::Null);
    }
    if let Err(e) = state.index.patch(&src, rec) {
        return fail(q, idx, format!("账本写不进去：{e}"));
    }
    state.sync.mark_dirty(false);
    if let Err(e) = crate::cloud::meta::ensure(&drv, &book_id_str(&src), &item.title, total).await {
        tracing::warn!(error = %e, "写云端清单失败（不影响上传）");
    }
    q.update(idx, |it| {
        it.status = "done".into();
        it.file_id = got.file_id.clone();
        it.size = got.size;
        it.uploaded = 1;
        it.count = total;
        it.stage = "完成".into();
        it.error.clear();
    });
    Outcome::Done
}

#[cfg(test)]
#[cfg(test)]
pub(crate) mod testkit {
    use super::*;
    use crate::cloud::Hub;
    use crate::cloud::{BoxFut, DResult, HttpRequest, HttpResponse, Transport};
    use crate::host::NullHost;
    use base64::Engine;
    use std::collections::VecDeque;
    use std::sync::Mutex;


    /// 1×1 的 PNG（image crate 能解，转成 JPEG 后 `sendPhoto` 才收）
    pub(crate) const PNG_1PX: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    pub(crate) struct Fake {
        pub(crate) replies: Mutex<VecDeque<DResult<HttpResponse>>>,
        pub(crate) seen: Mutex<Vec<HttpRequest>>,
    }

    impl Fake {
        pub(crate) fn new(replies: Vec<DResult<HttpResponse>>) -> Arc<Self> {
            Arc::new(Self {
                replies: Mutex::new(replies.into()),
                seen: Mutex::new(Vec::new()),
            })
        }
        pub(crate) fn count(&self) -> usize {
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

    pub(crate) fn ok(body: &str) -> DResult<HttpResponse> {
        Ok(HttpResponse {
            status: 200,
            body: body.as_bytes().to_vec(),
        })
    }

    pub(crate) fn no_content() -> DResult<HttpResponse> {
        Ok(HttpResponse {
            status: 204,
            body: Vec::new(),
        })
    }

    /// 两个对象存储库：`src`（源，能删）与 `dst`（目标，有公开前缀）。
    pub(crate) fn s3_pair(cfg: &mut Value) {
        cfg["stores"] = json!([
            {"key": "src", "label": "源桶", "provider": "s3",
             "endpoint": "https://src.example.com", "region": "auto", "bucket": "srcb",
             "accessKey": "a".repeat(32), "secretKey": "s", "prefix": "mh"},
            {"key": "dst", "label": "目标桶", "provider": "s3",
             "endpoint": "https://dst.example.com", "region": "auto", "bucket": "dstb",
             "accessKey": "b".repeat(32), "secretKey": "t", "prefix": "mh",
             "publicBase": "https://pub.example.com"}
        ]);
        cfg["defaultStore"] = json!("src");
    }

    /// 一本书的账本记录（在 src 库里、两张图、已建过一个阅读页）。
    pub(crate) fn src_rec() -> Map<String, Value> {
        let mut rec = Map::new();
        rec.insert("title".into(), json!("书A"));
        rec.insert("store".into(), json!("src"));
        rec.insert("channel".into(), json!(""));
        rec.insert("kind".into(), json!("photo"));
        rec.insert("mode".into(), json!("pages"));
        rec.insert(
            "pageFiles".into(),
            json!({"1": "mh/1/p0001.jpg", "2": "mh/1/p0002.jpg"}),
        );
        rec.insert("pageNames".into(), json!({"1": "001.png", "2": "002.png"}));
        rec.insert("pages".into(), json!([{
            "num": 1, "url": "https://telegra.ph/Book-01", "path": "Book-01",
            "images": 2, "title": "书A"
        }]));
        rec.insert("uploadedCount".into(), json!(2));
        rec.insert("totalCount".into(), json!(2));
        rec
    }

    /// 编辑页面的成功回执（`return_content=true` 要带回一张非空图）。
    pub(crate) fn edit_reply() -> DResult<HttpResponse> {
        ok(r#"{"ok":true,"result":{"path":"Book-01","url":"https://telegra.ph/Book-01","content":[{"tag":"figure","children":[{"tag":"img","attrs":{"src":"https://pub.example.com/x.jpg"}}]}]}}"#)
    }

    pub(crate) fn page_reply(i: usize) -> DResult<HttpResponse> {
        ok(&format!(
            r#"{{"ok":true,"result":{{"message_id":{i},"photo":[{{"file_id":"F{i}","width":10,"height":10,"file_size":9}}]}}}}"#
        ))
    }

    pub(crate) fn book_dir(tag: &str, n: usize) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "mh-qrun-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&root);
        let data = root.join("data");
        let book = root.join("lib").join("书A");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&book).unwrap();
        let png = base64::engine::general_purpose::STANDARD
            .decode(PNG_1PX)
            .unwrap();
        for i in 1..=n {
            std::fs::write(book.join(format!("{i:03}.png")), &png).unwrap();
        }
        (data, book)
    }

    pub(crate) fn write_cfg(telegraph_token: &str) -> Value {
        json!({
            "stores": [{"key": "main", "label": "TG", "provider": "telegram",
                        "chatId": "-100", "botToken": "T",
                        "workersBase": "https://w.dev/i"}],
            "defaultStore": "main",
            "telegraphToken": telegraph_token,
            "maxImagesPerPage": 300,
            "pageBudgetBytes": 61440,
            "minSendIntervalSec": 0
        })
    }

    pub(crate) fn make_state(data: &Path, fake: Arc<Fake>) -> Arc<AppState> {
        AppState::with_cloud(
            PathBuf::from("web"),
            data.to_path_buf(),
            Arc::new(NullHost),
            Hub::with_transport(fake),)
    }

    pub(crate) async fn wait_done(state: &Arc<AppState>) -> Value {
        for _ in 0..300 {
            let snap = state.queue.snapshot();
            let running = snap.get("running").and_then(Value::as_bool).unwrap_or(false);
            let pending = snap.get("pending").and_then(Value::as_u64).unwrap_or(0);
            if !running && pending == 0 {
                return snap;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("队列 6 秒还没跑完：{}", state.queue.snapshot());
    }

}

#[cfg(test)]
mod run_tests {
    use super::*;
    use super::testkit::*;

    #[tokio::test]
    async fn pages_mode_uploads_then_builds_one_page_and_updates_ledger() {
        let (data, book) = book_dir("pages", 3);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![
            page_reply(1),
            page_reply(2),
            page_reply(3),
            ok(r#"{"ok":true,"result":{"path":"Book-01","url":"https://telegra.ph/Book-01","title":"书A"}}"#),
        ]);
        let state = make_state(&data, fake.clone());
        let cfg = state.config();
        let p = book.to_string_lossy().to_string();
        assert_eq!(state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &cfg), 1);
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        let item = &snap["items"][0];
        assert_eq!(item["status"], "done", "{snap}");
        assert_eq!(item["uploaded"], 3);
        assert_eq!(item["count"], 3);
        assert_eq!(item["pages"][0], "https://telegra.ph/Book-01");

        let rec = state.index.get(&p).expect("账本要有记录");
        assert_eq!(rec["store"], "main");
        assert_eq!(rec["mode"], "pages");
        assert_eq!(rec["uploadedCount"], 3);
        assert_eq!(rec["totalCount"], 3);
        let pf = rec["pageFiles"].as_object().expect("pageFiles");
        assert_eq!(pf.len(), 3);
        assert_eq!(pf["1"], "F1");
        let pg = rec["pages"].as_array().expect("pages");
        assert_eq!(pg.len(), 1, "3 张不该切成两页");
        assert_eq!(pg[0]["images"], 3);

        // 3 次 sendPhoto + 1 次 createPage；正文里三张都在
        assert_eq!(fake.count(), 4);
        let last = fake.seen.lock().unwrap().last().cloned().unwrap();
        assert!(last.url.ends_with("/createPage"), "{}", last.url);
        let body = String::from_utf8_lossy(&last.body);
        assert!(body.contains("F1") && body.contains("F2") && body.contains("F3"));
        // 上传的字节必须是 JPEG（库里是 PNG，sendPhoto 只稳定认 JPEG/PNG）
        let first = fake.seen.lock().unwrap()[0].clone();
        assert!(
            first.body.windows(3).any(|w| w == [0xff, 0xd8, 0xff]),
            "第 1 张应当是 JPEG"
        );
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn retry_skips_uploaded_pages_and_reuses_the_page() {
        let (data, book) = book_dir("retry", 3);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![
            page_reply(1),
            page_reply(2),
            page_reply(3),
            ok(r#"{"ok":true,"result":{"path":"Book-01","url":"https://telegra.ph/Book-01","title":"书A"}}"#),
        ]);
        let state = make_state(&data, fake.clone());
        let cfg = state.config();
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &cfg);
        state.queue.start(Arc::clone(&state));
        let _ = wait_done(&state).await;
        assert_eq!(fake.count(), 4);

        let before = state.index.get(&p).expect("账本");
        assert_eq!(
            before.get("pages").and_then(Value::as_array).map(|a| a.len()),
            Some(1),
            "重跑前账本里必须有页面：{:?}", before
        );
        // 标成失败再重跑：已传的 3 张一张都不许重传，页面张数没变 → 直接复用
        let job_id = state.queue.lock()[0].id;
        state.queue.update(job_id, |it| {
            it.status = "error".into();
            it.error = "手动制造".into();
        });
        assert_eq!(state.queue.revive(&[p.clone()]), 1);
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        assert_eq!(
            snap["items"][0]["status"],
            "done",
            "{snap} / 请求：{:?}",
            fake.seen.lock().unwrap().iter().map(|r| r.url.clone()).collect::<Vec<_>>()
        );
        assert_eq!(fake.count(), 4, "重试不该再发任何请求（连页面都不用改）");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn pack_mode_uploads_one_zip() {
        let (data, book) = book_dir("pack", 3);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg(""))
            .unwrap())
            .unwrap();
        let fake = Fake::new(vec![ok(
            r#"{"ok":true,"result":{"message_id":1,"document":{"file_id":"DOC1","file_size":123}}}"#,
        )]);
        let state = make_state(&data, fake.clone());
        let cfg = state.config();
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "pack", "", &Map::new(), &cfg);
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "done", "{snap}");
        let rec = state.index.get(&p).expect("账本要有记录");
        assert_eq!(rec["mode"], "pack");
        assert_eq!(rec["fileId"], "DOC1");
        assert_eq!(rec["totalCount"], 3, "目录书整包的页数 = 图片数");
        assert_eq!(rec["kind"], "zip");
        assert_eq!(fake.count(), 1);
        let seen = fake.seen.lock().unwrap();
        let body = String::from_utf8_lossy(&seen[0].body);
        assert!(body.contains("filename=\"up_"), "整包名要带上书 id：{body}");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn cross_store_is_refused_before_uploading() {
        let (data, book) = book_dir("cross", 2);
        let mut cfg = write_cfg("");
        cfg["stores"] = json!([
            {"key": "main", "provider": "telegram", "chatId": "-1", "botToken": "T"},
            {"key": "r2", "provider": "s3", "endpoint": "https://e.r2.cloudflarestorage.com",
             "bucket": "b", "accessKey": "a".repeat(32), "secretKey": "s", "prefix": "mh"}
        ]);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let state = make_state(&data, Fake::new(Vec::new()));
        let p = book.to_string_lossy().to_string();
        // 账本说这本书已经在 r2 了，而且有引用
        let mut rec = Map::new();
        rec.insert("store".into(), json!("r2"));
        rec.insert("pageFiles".into(), json!({"1": "mh/1/p0001.jpg"}));
        state.index.put(&p, rec).unwrap();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        let item = &snap["items"][0];
        assert_eq!(item["status"], "error");
        let err = item["error"].as_str().unwrap_or("");
        assert!(err.contains("已经在「r2」库里"), "{err}");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }
}

