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

    /// sendMediaGroup 的假回执：`n` 条，message_id/file_id 从 `start` 起编号。
    pub(crate) fn album_reply(start: usize, n: usize) -> DResult<HttpResponse> {
        let arr: Vec<Value> = (0..n)
            .map(|k| {
                let id = start + k;
                json!({
                    "message_id": 100 + id,
                    "photo": [{"file_id": format!("F{id}"), "width": 10, "height": 10, "file_size": 9}]
                })
            })
            .collect();
        ok(&json!({"ok": true, "result": arr}).to_string())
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
    use crate::cloud::{DResult, HttpResponse};

    #[tokio::test]
    async fn pages_mode_uploads_then_builds_one_page_and_updates_ledger() {
        let (data, book) = book_dir("pages", 3);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![
            album_reply(1, 3),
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

        // 1 次 sendMediaGroup（3 张相册）+ 1 次 createPage；正文里三张都在
        assert_eq!(fake.count(), 2);
        let up = fake.seen.lock().unwrap()[0].clone();
        assert!(up.url.ends_with("/sendMediaGroup"), "{}", up.url);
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
            album_reply(1, 3),
            ok(r#"{"ok":true,"result":{"path":"Book-01","url":"https://telegra.ph/Book-01","title":"书A"}}"#),
        ]);
        let state = make_state(&data, fake.clone());
        let cfg = state.config();
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &cfg);
        state.queue.start(Arc::clone(&state));
        let _ = wait_done(&state).await;
        assert_eq!(fake.count(), 2);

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
        assert_eq!(fake.count(), 2, "重试不该再发任何请求（连页面都不用改）");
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

    fn two_tg_stores(cfg: &mut Value) {
        cfg["stores"] = json!([
            {"key": "src", "label": "旧库", "provider": "telegram",
             "chatId": "-1001", "botToken": "T", "workersBase": "https://w.dev/i"},
            {"key": "dst", "label": "新库", "provider": "telegram",
             "chatId": "-1002", "botToken": "T", "workersBase": "https://w.dev/i"}
        ]);
        cfg["defaultStore"] = json!("src");
    }

    fn complete_rec(store: &str, pages: usize) -> Map<String, Value> {
        let mut rec = Map::new();
        rec.insert("title".into(), json!("书A"));
        rec.insert("store".into(), json!(store));
        rec.insert("partial".into(), json!(false));
        let pf: Map<String, Value> = (1..=pages)
            .map(|n| (n.to_string(), json!(format!("OLD{n}"))))
            .collect();
        rec.insert("pageFiles".into(), Value::Object(pf));
        rec.insert(
            "pageNames".into(),
            Value::Object(
                (1..=pages)
                    .map(|n| (n.to_string(), json!(format!("{n:03}.png"))))
                    .collect(),
            ),
        );
        rec.insert(
            "pages".into(),
            json!([{"num": 1, "url": "https://telegra.ph/Book-01", "path": "Book-01",
                    "images": pages, "title": "书A"}]),
        );
        rec.insert("uploadedCount".into(), json!(pages));
        rec.insert("totalCount".into(), json!(pages));
        rec
    }

    #[tokio::test]
    async fn cross_store_retransfer_is_allowed_and_switches_after_success() {
        let (data, book) = book_dir("crossok", 2);
        let mut cfg = write_cfg("TGPH");
        two_tg_stores(&mut cfg);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(vec![album_reply(1,2), edit_reply()]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.index.put(&p, complete_rec("src", 2)).unwrap();
        state
            .queue
            .add(&[p.clone()], &Map::new(), "", "dst", &Map::new(), &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "done", "{snap}");
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["store"], "dst");
        assert_eq!(rec["pageFiles"].as_object().unwrap()["1"], "F1");
        assert_eq!(rec["pages"][0]["url"], "https://telegra.ph/Book-01");
        assert!(rec.get("moveFiles").is_none(), "提交后暂存字段要清掉：{rec:?}");
        assert_eq!(fake.count(), 2, "1 个相册 + 1 次改页");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn failed_cross_store_retransfer_keeps_old_store_and_clears_partial() {
        let (data, book) = book_dir("crossfail", 12);
        let mut cfg = write_cfg("TGPH");
        two_tg_stores(&mut cfg);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(vec![
            album_reply(1, 10),
            Ok(HttpResponse {
                status: 400,
                body: br#"{"ok":false,"description":"boom"}"#.to_vec(),
            }),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.index.put(&p, complete_rec("src", 12)).unwrap();
        state
            .queue
            .add(&[p.clone()], &Map::new(), "", "dst", &Map::new(), &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "error", "{snap}");
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["store"], "src", "新库没传完，旧库不能换掉");
        assert_eq!(rec["partial"], json!(false), "旧完整云书不能被降级成 partial");
        assert_eq!(rec["pageFiles"].as_object().unwrap()["1"], "OLD1");
        assert_eq!(rec["pageFiles"].as_object().unwrap().len(), 12);
        assert_eq!(rec["pages"][0]["url"], "https://telegra.ph/Book-01");
        assert_eq!(rec["uploadingStore"], "dst");
        assert_eq!(rec["moveFiles"].as_object().unwrap().len(), 10);
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    fn media_json(req: &crate::cloud::HttpRequest) -> Value {
        let body = String::from_utf8_lossy(&req.body);
        let key = "name=\"media\"\r\n\r\n";
        let start = body.find(key).expect("multipart 里要有 media 字段") + key.len();
        let end = body[start..].find("\r\n--").expect("media 字段要有结尾") + start;
        serde_json::from_str(&body[start..end]).expect("media 要是 JSON")
    }

    fn create_page_reply() -> DResult<HttpResponse> {
        ok(r#"{"ok":true,"result":{"path":"Book-01","url":"https://telegra.ph/Book-01","title":"书A"}}"#)
    }

    #[tokio::test]
    async fn remove_running_item_drops_it_and_requests_cancel() {
        let (data, book) = book_dir("rmrun", 2);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let state = make_state(&data, Fake::new(Vec::new()));
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        let job_id = state.queue.lock()[0].id;
        state.queue.update(job_id, |it| it.status = "running".into());
        assert_eq!(state.queue.remove(&[p.clone()]), 1, "正在跑的那本也必须能移除");
        assert!(state.queue.cancelled(), "移除运行中的项要请求停止当前上传");
        assert!(state.queue.snapshot()["items"].as_array().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn tg_album_batches_23_pages_and_persists_msg_ids() {
        let (data, book) = book_dir("alb23", 23);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![
            album_reply(1, 10),
            album_reply(11, 10),
            album_reply(21, 3),
            create_page_reply(),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "done", "{snap}");
        let seen = fake.seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 4, "3 个相册 + 1 个阅读页");
        for (i, want) in [10usize, 10, 3].iter().enumerate() {
            assert!(seen[i].url.ends_with("/sendMediaGroup"), "{}", seen[i].url);
            let media = media_json(&seen[i]);
            let arr = media.as_array().expect("media 数组");
            assert_eq!(arr.len(), *want, "第 {} 批张数", i + 1);
            assert_eq!(arr[0]["media"], "attach://mn0");
            assert!(arr[0].get("caption").is_some());
            assert!(arr[1].get("caption").is_none(), "只有首项带 caption");
            let body = String::from_utf8_lossy(&seen[i].body);
            let cap = arr[0]["caption"].as_str().unwrap_or("");
            assert!(body.contains(cap), "caption 要进 multipart：{cap}");
        }
        assert!(String::from_utf8_lossy(&seen[0].body).contains("第 1–10 页 / 共 23 页"));
        assert!(String::from_utf8_lossy(&seen[1].body).contains("第 11–20 页 / 共 23 页"));
        assert!(String::from_utf8_lossy(&seen[2].body).contains("第 21–23 页 / 共 23 页"));
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["pageFiles"].as_object().unwrap().len(), 23);
        let pm = rec["pageMsgIds"].as_object().expect("pageMsgIds");
        assert_eq!(pm.len(), 23);
        assert_eq!(pm["1"], 101);
        assert_eq!(pm["23"], 123);
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn tg_album_resume_skips_existing_prefix() {
        let (data, book) = book_dir("albres", 15);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![album_reply(6, 10), create_page_reply()]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        let mut rec = Map::new();
        rec.insert("title".into(), json!("书A"));
        rec.insert("store".into(), json!("main"));
        rec.insert(
            "pageFiles".into(),
            json!({"1":"OLD1","2":"OLD2","3":"OLD3","4":"OLD4","5":"OLD5"}),
        );
        state.index.put(&p, rec).unwrap();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "done", "{snap}");
        let seen = fake.seen.lock().unwrap().clone();
        let up = String::from_utf8_lossy(&seen[0].body);
        for n in 1..=5 {
            assert!(!up.contains(&format!("p{n:04}.jpg")), "已传页不能重传：p{n:04}");
        }
        for n in 6..=15 {
            assert!(up.contains(&format!("p{n:04}.jpg")), "缺页要补齐：p{n:04}");
        }
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["pageFiles"].as_object().unwrap().len(), 15);
        assert_eq!(rec["pageMsgIds"].as_object().unwrap().len(), 10);
        assert_eq!(rec["pageFiles"]["1"], "OLD1");
        assert_eq!(rec["pageFiles"]["6"], "F6");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn tg_album_failure_keeps_previous_batches_on_disk() {
        let (data, book) = book_dir("albfail", 23);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![
            album_reply(1, 10),
            Ok(HttpResponse {
                status: 400,
                body: br#"{"ok":false,"description":"Bad Request: message is too long"}"#.to_vec(),
            }),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        state.queue.start(Arc::clone(&state));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "error", "{snap}");
        assert_eq!(fake.count(), 2, "失败后不该再建阅读页");
        let rec = state.index.get(&p).expect("账本");
        let pf = rec["pageFiles"].as_object().expect("pageFiles");
        assert_eq!(pf.len(), 10, "失败那一批一页都不能写");
        assert!(pf.keys().all(|k| k.parse::<usize>().unwrap_or(99) <= 10));
        assert_eq!(rec["pageMsgIds"].as_object().unwrap().len(), 10);
        let disk = mh_core::index::Index::new(&data);
        let on_disk = disk.get(&p).expect("磁盘账本");
        assert_eq!(
            on_disk["pageFiles"].as_object().map(|m| m.len()),
            Some(10),
            "之前成功批次必须已落盘"
        );
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn tg_album_move_stays_atomic_until_commit() {
        let (data, book) = book_dir("albmv", 12);
        let mut cfg = write_cfg("TGPH");
        cfg["stores"] = json!([
            {"key": "src", "label": "旧", "provider": "telegram",
             "chatId": "-1001", "botToken": "T", "workersBase": "https://w.dev/i"},
            {"key": "dst", "label": "新", "provider": "telegram",
             "chatId": "-1002", "botToken": "T", "workersBase": "https://w.dev/i"}
        ]);
        cfg["defaultStore"] = json!("src");
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(vec![
            album_reply(1, 10),
            Ok(HttpResponse {
                status: 400,
                body: br#"{"ok":false,"description":"boom"}"#.to_vec(),
            }),
            album_reply(11, 2),
            edit_reply(),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        let mut rec = Map::new();
        rec.insert("title".into(), json!("书A"));
        rec.insert("store".into(), json!("src"));
        rec.insert(
            "pageFiles".into(),
            Value::Object((1..=12).map(|n| (n.to_string(), json!(format!("OLD{n}")))).collect()),
        );
        rec.insert(
            "pages".into(),
            json!([{"num":1,"url":"https://telegra.ph/Book-01","path":"Book-01","images":12,"title":"书A"}]),
        );
        state.index.put(&p, rec).unwrap();
        state
            .queue
            .add_move(&[p.clone()], &Map::new(), "dst", &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "error", "{snap}");
        let mid = state.index.get(&p).expect("账本");
        assert_eq!(mid["store"], "src", "中途失败不能换库");
        assert_eq!(mid["pageFiles"].as_object().unwrap()["1"], "OLD1");
        assert_eq!(mid["moveFiles"].as_object().unwrap().len(), 10);
        assert_eq!(mid["moveMsgIds"].as_object().unwrap().len(), 10);
        assert!(mid.get("pageMsgIds").is_none(), "没提交不能写正式 pageMsgIds");

        assert_eq!(state.queue.revive(&[p.clone()]), 1);
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "done", "{snap}");
        let done = state.index.get(&p).expect("账本");
        assert_eq!(done["store"], "dst");
        assert_eq!(done["pageFiles"].as_object().unwrap().len(), 12);
        assert_eq!(done["pageFiles"]["11"], "F11");
        assert_eq!(done["pageMsgIds"].as_object().unwrap().len(), 12);
        assert_eq!(done["pageMsgIds"]["12"], 112);
        assert!(done.get("moveFiles").is_none());
        assert!(done.get("moveNames").is_none());
        assert!(done.get("moveMsgIds").is_none());
        assert_eq!(done["pages"][0]["url"], "https://telegra.ph/Book-01");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn complete_cloud_reupload_failure_keeps_partial_false() {
        let (data, book) = book_dir("keepfull", 3);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![
            album_reply(3, 1),
            Ok(HttpResponse {
                status: 500,
                body: b"boom".to_vec(),
            }),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        let mut rec = complete_rec("main", 2);
        rec.insert("pages".into(), json!([{"num": 1, "url": "https://telegra.ph/Book-01",
            "path": "Book-01", "images": 2, "title": "书A"}]));
        state.index.put(&p, rec).unwrap();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "error", "{snap}");
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["partial"], json!(false), "完整云书重传失败不能变 partial");
        assert_eq!(rec["store"], "main");
        assert_eq!(rec["pages"][0]["url"], "https://telegra.ph/Book-01");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn first_upload_failure_still_marks_partial() {
        let (data, book) = book_dir("firstpart", 12);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&write_cfg("TGPH")).unwrap())
            .unwrap();
        let fake = Fake::new(vec![
            album_reply(1, 10),
            Ok(HttpResponse {
                status: 400,
                body: br#"{"ok":false,"description":"boom"}"#.to_vec(),
            }),
        ]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        assert_eq!(snap["items"][0]["status"], "error", "{snap}");
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["partial"], json!(true), "首次新传未完成必须记 partial");
        assert_eq!(rec["pageFiles"].as_object().unwrap().len(), 10);
        assert_eq!(rec["uploadingStore"], "main");
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn missing_public_base_is_done_with_note_not_error() {
        let (data, book) = book_dir("nobase", 2);
        let mut cfg = write_cfg("TGPH");
        cfg["stores"][0]["workersBase"] = json!("");
        cfg["workersBase"] = json!("");
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(vec![album_reply(1, 2)]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let snap = wait_done(&state).await;
        let item = &snap["items"][0];
        assert_eq!(item["status"], "done", "{snap}");
        let note = item["note"].as_str().unwrap_or("");
        assert!(note.contains("未配置公开阅读页地址"), "{note}");
        assert!(item["pages"].as_array().map(|a| a.is_empty()).unwrap_or(false));
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["store"], "main");
        assert_eq!(rec["partial"], json!(false));
        assert_eq!(rec["pageFiles"].as_object().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn cancel_interrupts_tg_batch_gap_quickly() {
        let (data, book) = book_dir("gapcancel", 12);
        let mut cfg = write_cfg("TGPH");
        cfg["minSendIntervalSec"] = json!(3);
        std::fs::write(data.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();
        let fake = Fake::new(vec![album_reply(1, 10)]);
        let state = make_state(&data, fake.clone());
        let p = book.to_string_lossy().to_string();
        state.queue.add(&[p.clone()], &Map::new(), "", "", &Map::new(), &state.config());
        assert!(state.queue.start(Arc::clone(&state)));
        let t0 = Instant::now();
        for _ in 0..200 {
            if fake.count() >= 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(fake.count() >= 1, "第一批相册应该已经发出去");
        assert!(state.queue.cancel());
        for _ in 0..200 {
            let snap = state.queue.snapshot();
            if !snap["running"].as_bool().unwrap_or(false) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            !state.queue.snapshot()["running"].as_bool().unwrap_or(false),
            "取消后队列应停下"
        );
        assert!(
            t0.elapsed() < std::time::Duration::from_secs(3),
            "取消后不能空等完整 30 秒节流：{:?}",
            t0.elapsed()
        );
        assert_eq!(fake.count(), 1, "取消后不该再发第二批");
        let rec = state.index.get(&p).expect("账本");
        assert_eq!(rec["pageFiles"].as_object().map(|m| m.len()), Some(10));
        let _ = std::fs::remove_dir_all(book.parent().unwrap().parent().unwrap());
    }
}

