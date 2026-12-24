use super::*;

impl Driver for TgDriver {
    fn key(&self) -> &str {
        &self.key
    }

    fn label(&self) -> &str {
        &self.label
    }

    fn provider(&self) -> &'static str {
        "telegram"
    }

    fn tg_client(&self) -> Option<std::sync::Arc<TgClient>> {
        Some(self.client.clone())
    }

    fn kind(&self) -> &str {
        &self.kind
    }

    fn channel(&self) -> &str {
        &self.channel
    }

    /// 出图前缀必须归一成「以 `/i/` 结尾」。
    ///
    /// 用户可能只填到根域（`https://x.workers.dev`），少这一段整页图全 404，
    /// 而页面本身还是建成功了 —— 看起来像"上传成功但没图"。
    fn public_base(&self) -> String {
        let base = self.workers_base.trim();
        if base.is_empty() {
            return String::new();
        }
        let mut b = base.trim_end_matches('/').to_string();
        if !b.ends_with("/i") {
            b.push_str("/i");
        }
        b.push('/');
        b
    }

    fn put_page<'a>(
        &'a self,
        data: Vec<u8>,
        _book_id: &'a str,
        page_no: usize,
        caption: &'a str,
    ) -> BoxFut<'a, DResult<String>> {
        Box::pin(async move {
            let name = format!("p{page_no:04}.jpg");
            let got = self
                .client
                .send_photo(&self.channel, data, &name, caption)
                .await?;
            Ok(got.file_id)
        })
    }

    fn put_pages_batch<'a>(
        &'a self,
        items: Vec<(usize, Vec<u8>)>,
        _book_id: &'a str,
        caption: &'a str,
    ) -> BoxFut<'a, DResult<Vec<PageUploadRef>>>
    where
        Self: Sync,
    {
        Box::pin(async move {
            if items.is_empty() {
                return Ok(Vec::new());
            }
            if items.len() == 1 {
                let (no, data) = items[0].clone();
                let name = format!("p{no:04}.jpg");
                let got = self
                    .client
                    .send_photo(&self.channel, data, &name, caption)
                    .await?;
                return Ok(vec![PageUploadRef {
                    file_id: got.file_id,
                    message_id: got.message_id,
                }]);
            }
            let photos: Vec<(String, Vec<u8>)> = items
                .into_iter()
                .map(|(no, data)| (format!("p{no:04}.jpg"), data))
                .collect();
            let refs = self
                .client
                .send_media_group(&self.channel, photos, caption)
                .await?;
            Ok(refs
                .into_iter()
                .map(|r| PageUploadRef {
                    file_id: r.file_id,
                    message_id: r.message_id,
                })
                .collect())
        })
    }

    fn put_pack<'a>(
        &'a self,
        path: &'a Path,
        _book_id: &'a str,
        title: &'a str,
    ) -> BoxFut<'a, DResult<PackRef>> {
        Box::pin(async move {
            let data =
                std::fs::read(path).map_err(|e| format!("读不了 {}：{e}", path.display()))?;
            let name = path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "book.zip".to_string());
            let is_pdf = path.to_string_lossy().to_lowercase().ends_with(".pdf");
            let got = self
                .client
                .send_document(&self.channel, &name, data.clone(), title)
                .await?;
            Ok(PackRef {
                kind: if is_pdf {
                    "pdf".to_string()
                } else {
                    "zip".to_string()
                },
                size: if got.size > 0 {
                    got.size
                } else {
                    data.len() as u64
                },
                file_id: got.file_id,
            })
        })
    }

    fn get_to<'a>(&'a self, reference: &'a str, dest: &'a Path) -> BoxFut<'a, DResult<u64>> {
        Box::pin(async move { self.client.save_to(reference, dest).await })
    }

    fn probe<'a>(&'a self) -> BoxFut<'a, (bool, Value)> {
        Box::pin(async move {
            match self.client.get_me().await {
                Ok(me) => {
                    let username = me
                        .get("username")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    (
                        true,
                        json!({
                            "bot": if username.is_empty() { "?".to_string() } else { format!("@{username}") },
                            // 自检要拿这个 id 去问 getChatMember（是不是管理员）
                            "id": me.get("id").and_then(Value::as_i64).unwrap_or(0),
                            "name": me.get("first_name").and_then(Value::as_str).unwrap_or(""),
                            "channel": self.channel,
                            "publicBase": if self.public_base().is_empty() {
                                "（没填，建不了阅读页）".to_string()
                            } else {
                                self.public_base()
                            },
                        }),
                    )
                }
                Err(e) => (false, json!(e)),
            }
        })
    }

    fn get_bytes<'a>(&'a self, reference: &'a str) -> BoxFut<'a, DResult<Vec<u8>>> {
        Box::pin(async move { self.client.fetch(reference).await })
    }

    fn usage<'a>(&'a self) -> BoxFut<'a, Usage> {
        // 频道没有"容量"这回事（官方不限），所以给的是"不知道"而不是 0。
        Box::pin(async { Usage::unknown(0) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::HttpResponse;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    /// 假传输：按顺序回放预设响应，并记录收到的每个请求。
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

        fn seen(&self) -> Vec<HttpRequest> {
            self.seen.lock().unwrap_or_else(|e| e.into_inner()).clone()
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

    fn json_ok(body: &str) -> DResult<HttpResponse> {
        Ok(HttpResponse {
            status: 200,
            body: body.as_bytes().to_vec(),
        })
    }

    fn client(fake: Arc<Fake>, delays: Arc<Mutex<Vec<u64>>>) -> TgClient {
        TgClient::new("TOKEN", None, fake).with_delay(Arc::new(move |s| {
            delays.lock().unwrap_or_else(|e| e.into_inner()).push(s);
            Duration::ZERO
        }))
    }

    #[tokio::test]
    async fn send_document_builds_multipart_with_bytes() {
        let fake = Fake::new(vec![json_ok(
            r#"{"ok":true,"result":{"message_id":9,"document":{"file_id":"F1","file_size":5}}}"#,
        )]);
        let c = client(fake.clone(), Arc::new(Mutex::new(Vec::new())));
        let got = c
            .send_document("-1001", "book.zip", b"hello".to_vec(), "标题")
            .await
            .expect("应当成功");
        assert_eq!(got.file_id, "F1");
        assert_eq!(got.size, 5);
        let req = &fake.seen()[0];
        assert!(req.url.ends_with("/botTOKEN/sendDocument"), "{}", req.url);
        let ctype = &req.headers[0].1;
        assert!(
            ctype.starts_with("multipart/form-data; boundary="),
            "{ctype}"
        );
        let body = String::from_utf8_lossy(&req.body);
        assert!(body.contains("name=\"chat_id\""));
        assert!(body.contains("-1001"));
        assert!(body.contains("filename=\"book.zip\""));
        assert!(body.contains("hello"));
        assert!(body.contains("标题"));
    }

    #[tokio::test]
    async fn send_photo_picks_the_largest_size() {
        let fake = Fake::new(vec![json_ok(
            r#"{"ok":true,"result":{"message_id":3,"photo":[
                {"file_id":"small","width":90,"height":90,"file_size":100},
                {"file_id":"big","width":1280,"height":960,"file_size":900},
                {"file_id":"mid","width":320,"height":240,"file_size":300}]}}"#,
        )]);
        let c = client(fake, Arc::new(Mutex::new(Vec::new())));
        let got = c
            .send_photo("-1", b"jpegbytes".to_vec(), "p0001.jpg", "")
            .await
            .expect("应当成功");
        assert_eq!(got.file_id, "big", "挑错档位手机上就是糊的");
    }

    #[tokio::test]
    async fn retries_on_429_after_the_told_seconds() {
        let fake = Fake::new(vec![
            Ok(HttpResponse {
                status: 429,
                body: br#"{"ok":false,"description":"Too Many Requests: retry after 2","parameters":{"retry_after":2}}"#.to_vec(),
            }),
            json_ok(r#"{"ok":true,"result":{"id":1,"username":"bot"}}"#),
        ]);
        let delays = Arc::new(Mutex::new(Vec::new()));
        let c = client(fake.clone(), delays.clone());
        let me = c.get_me().await.expect("第二次应当成功");
        assert_eq!(me.get("username").and_then(Value::as_str), Some("bot"));
        assert_eq!(fake.seen().len(), 2);
        assert_eq!(*delays.lock().unwrap(), vec![3], "retry_after 2 → 等 3 秒");
    }

    #[tokio::test]
    async fn token_errors_are_not_retried() {
        let fake = Fake::new(vec![Ok(HttpResponse {
            status: 401,
            body: br#"{"ok":false,"description":"Unauthorized"}"#.to_vec(),
        })]);
        let c = client(fake.clone(), Arc::new(Mutex::new(Vec::new())));
        let err = c.get_me().await.expect_err("必须报错");
        assert!(err.contains("Unauthorized"), "{err}");
        assert_eq!(
            fake.seen().len(),
            1,
            "4xx 重试一百次也一样，别白等用户的时间"
        );
    }

    #[tokio::test]
    async fn retries_connection_errors_with_backoff() {
        let fake = Fake::new(vec![
            Err("连不上 api.telegram.org：timed out".to_string()),
            json_ok(r#"{"ok":true,"result":{"id":1}}"#),
        ]);
        let delays = Arc::new(Mutex::new(Vec::new()));
        let c = client(fake.clone(), delays.clone());
        c.get_me().await.expect("第二次应当成功");
        assert_eq!(fake.seen().len(), 2);
        assert_eq!(*delays.lock().unwrap(), vec![1]);
    }

    #[tokio::test]
    async fn non_json_says_what_it_got() {
        let fake = Fake::new(vec![Ok(HttpResponse {
            status: 502,
            body: b"<html>bad gateway</html>".to_vec(),
        })]);
        let c = client(fake, Arc::new(Mutex::new(Vec::new())));
        let err = c.get_me().await.expect_err("必须报错");
        assert!(err.contains("返回不是 JSON"), "{err}");
        assert!(err.contains("bad gateway"), "{err}");
    }

    #[tokio::test]
    async fn save_to_writes_via_part_file() {
        let fake = Fake::new(vec![
            json_ok(r#"{"ok":true,"result":{"file_path":"photos/file_1.jpg"}}"#),
            Ok(HttpResponse {
                status: 200,
                body: b"IMAGEDATA".to_vec(),
            }),
        ]);
        let c = client(fake.clone(), Arc::new(Mutex::new(Vec::new())));
        let dir = std::env::temp_dir().join(format!("mh-tg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("page.jpg");
        let n = c.save_to("F1", &dest).await.expect("应当成功");
        assert_eq!(n, 9);
        assert_eq!(std::fs::read(&dest).unwrap(), b"IMAGEDATA");
        assert!(!std::path::Path::new(&format!("{}.part", dest.display())).exists());
        let urls: Vec<String> = fake.seen().iter().map(|r| r.url.clone()).collect();
        assert!(
            urls[1].contains("/file/botTOKEN/photos/file_1.jpg"),
            "{urls:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn public_base_normalizes_to_i_slash() {
        let mk = |wb: &str| {
            let fake = Fake::new(Vec::new());
            let mut row = Map::new();
            row.insert("key".into(), json!("main"));
            row.insert("chatId".into(), json!("-1"));
            row.insert("botToken".into(), json!("T"));
            row.insert("workersBase".into(), json!(wb));
            TgDriver::from_row(&Map::new(), &row, fake).expect("应当造得出来")
        };
        assert_eq!(
            mk("https://x.workers.dev").public_base(),
            "https://x.workers.dev/i/"
        );
        assert_eq!(
            mk("https://x.workers.dev/").public_base(),
            "https://x.workers.dev/i/"
        );
        assert_eq!(
            mk("https://x.workers.dev/i").public_base(),
            "https://x.workers.dev/i/"
        );
        assert_eq!(
            mk("https://x.workers.dev/i/").public_base(),
            "https://x.workers.dev/i/"
        );
        assert_eq!(mk("").public_base(), "", "没填就是没填，不许编一个");
    }

    #[test]
    fn driver_requires_token_and_channel() {
        let fake = Fake::new(Vec::new());
        let mut row = Map::new();
        row.insert("key".into(), json!("main"));
        let err = TgDriver::from_row(&Map::new(), &row, fake.clone())
            .err()
            .unwrap_or_default();
        assert!(err.contains("Bot Token"), "{err}");
        row.insert("botToken".into(), json!("T"));
        let err = TgDriver::from_row(&Map::new(), &row, fake)
            .err()
            .unwrap_or_default();
        assert!(err.contains("频道 ID"), "{err}");
    }

    #[tokio::test]
    async fn probe_reports_failure_with_reason() {
        let fake = Fake::new(vec![Ok(HttpResponse {
            status: 401,
            body: br#"{"ok":false,"description":"Unauthorized"}"#.to_vec(),
        })]);
        let mut row = Map::new();
        row.insert("key".into(), json!("main"));
        row.insert("chatId".into(), json!("-1"));
        row.insert("botToken".into(), json!("T"));
        let d = TgDriver::from_row(&Map::new(), &row, fake).unwrap();
        let (ok, info) = d.probe().await;
        assert!(!ok);
        assert!(
            info.as_str().unwrap_or("").contains("Unauthorized"),
            "{info}"
        );
    }

    fn tg_driver(fake: Arc<Fake>) -> TgDriver {
        let mut row = Map::new();
        row.insert("key".into(), json!("main"));
        row.insert("chatId".into(), json!("-100"));
        row.insert("botToken".into(), json!("T"));
        row.insert("workersBase".into(), json!("https://w.dev/i"));
        TgDriver::from_row(&Map::new(), &row, fake).expect("driver")
    }

    fn media_field(body: &[u8]) -> Value {
        let text = String::from_utf8_lossy(body);
        let key = "name=\"media\"\r\n\r\n";
        let start = text.find(key).expect("media field") + key.len();
        let end = text[start..].find("\r\n--").expect("media end") + start;
        serde_json::from_str(&text[start..end]).expect("media json")
    }

    #[test]
    fn largest_photo_picks_biggest_and_handles_missing() {
        let msg = json!({"photo": [
            {"file_id": "S", "width": 90, "height": 90},
            {"file_id": "L", "width": 800, "height": 1000},
            {"file_id": "M", "width": 320, "height": 640}
        ]});
        assert_eq!(largest_photo_file_id(&msg).as_deref(), Some("L"));
        assert_eq!(largest_photo_file_id(&json!({"photo": []})), None);
        assert_eq!(largest_photo_file_id(&json!({})), None);
        assert_eq!(largest_photo_file_id(&json!({"photo": [{"width": 1}]})), None);
    }

    #[tokio::test]
    async fn send_media_group_builds_multipart_and_parses_order() {
        let fake = Fake::new(vec![json_ok(
            r#"{"ok":true,"result":[
                {"message_id":101,"photo":[{"width":90,"height":90,"file_id":"S1"},{"width":800,"height":1000,"file_id":"L1"}]},
                {"message_id":102,"photo":[{"width":90,"height":90,"file_id":"S2"},{"width":800,"height":1000,"file_id":"L2"}]}
            ]}"#,
        )]);
        let c = client(fake.clone(), Arc::new(Mutex::new(Vec::new())));
        let got = c
            .send_media_group(
                "-100",
                vec![("p0001.jpg".into(), b"one".to_vec()), ("p0002.jpg".into(), b"two".to_vec())],
                "书 · 第 1–2 页 / 共 2 页",
            )
            .await
            .expect("should succeed");
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].file_id, "L1");
        assert_eq!(got[0].message_id, Some(101));
        assert_eq!(got[1].file_id, "L2");
        assert_eq!(got[1].message_id, Some(102));
        let req = &fake.seen()[0];
        assert!(req.url.ends_with("/sendMediaGroup"), "{}", req.url);
        let media = media_field(&req.body);
        let arr = media.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["media"], "attach://mn0");
        assert_eq!(arr[1]["media"], "attach://mn1");
        assert_eq!(arr[0]["caption"], "书 · 第 1–2 页 / 共 2 页");
        assert!(arr[1].get("caption").is_none());
        let body = String::from_utf8_lossy(&req.body);
        assert!(body.contains("name=\"mn0\"; filename=\"p0001.jpg\""));
        assert!(body.contains("name=\"mn1\"; filename=\"p0002.jpg\""));
        assert_eq!(body.matches("\"caption\"").count(), 1, "只有首项带 caption");
    }

    #[tokio::test]
    async fn send_media_group_rejects_wrong_count_and_single() {
        let fake = Fake::new(vec![json_ok(
            r#"{"ok":true,"result":[{"message_id":1,"photo":[{"file_id":"A","width":9,"height":9}]}]}"#,
        )]);
        let c = client(fake.clone(), Arc::new(Mutex::new(Vec::new())));
        let err = c
            .send_media_group(
                "-1",
                vec![("a.jpg".into(), b"a".to_vec()), ("b.jpg".into(), b"b".to_vec())],
                "",
            )
            .await
            .expect_err("count mismatch must fail");
        assert!(err.contains("条数不符"), "{err}");
        let err = c
            .send_media_group("-1", vec![("a.jpg".into(), b"a".to_vec())], "")
            .await
            .expect_err("single photo must fail");
        assert!(err.contains("2..=10"), "{err}");
        assert_eq!(fake.seen().len(), 1);
    }

    #[tokio::test]
    async fn put_pages_batch_single_uses_send_photo_and_maps_group() {
        let fake = Fake::new(vec![
            json_ok(r#"{"ok":true,"result":{"message_id":9,"photo":[{"file_id":"F1","width":10,"height":10}]}}"#),
            json_ok(
                r#"{"ok":true,"result":[
                    {"message_id":111,"photo":[{"file_id":"G11","width":10,"height":10}]},
                    {"message_id":112,"photo":[{"file_id":"G12","width":10,"height":10}]},
                    {"message_id":113,"photo":[{"file_id":"G13","width":10,"height":10}]},
                    {"message_id":114,"photo":[{"file_id":"G14","width":10,"height":10}]},
                    {"message_id":115,"photo":[{"file_id":"G15","width":10,"height":10}]},
                    {"message_id":116,"photo":[{"file_id":"G16","width":10,"height":10}]},
                    {"message_id":117,"photo":[{"file_id":"G17","width":10,"height":10}]},
                    {"message_id":118,"photo":[{"file_id":"G18","width":10,"height":10}]},
                    {"message_id":119,"photo":[{"file_id":"G19","width":10,"height":10}]},
                    {"message_id":120,"photo":[{"file_id":"G20","width":10,"height":10}]}
                ]}"#,
            ),
        ]);
        let d = tg_driver(fake.clone());
        let one = d
            .put_pages_batch(vec![(1, b"x".to_vec())], "book", "单页")
            .await
            .expect("single");
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].file_id, "F1");
        assert_eq!(one[0].message_id, Some(9));
        assert!(fake.seen()[0].url.ends_with("/sendPhoto"));

        let items: Vec<(usize, Vec<u8>)> = (11..=20).map(|n| (n, b"x".to_vec())).collect();
        let got = d
            .put_pages_batch(items, "book", "整批")
            .await
            .expect("group");
        assert_eq!(got.len(), 10);
        for (i, r) in got.iter().enumerate() {
            assert_eq!(r.file_id, format!("G{}", 11 + i));
            assert_eq!(r.message_id, Some(111 + i as u64));
        }
        let req = &fake.seen()[1];
        assert!(req.url.ends_with("/sendMediaGroup"));
        let body = String::from_utf8_lossy(&req.body);
        assert!(body.contains("filename=\"p0011.jpg\""));
        assert!(body.contains("filename=\"p0020.jpg\""));
    }

    struct Dummy {
        calls: Arc<Mutex<Vec<(usize, String)>>>,
    }

    impl Driver for Dummy {
        fn key(&self) -> &str {
            "dummy"
        }
        fn label(&self) -> &str {
            "Dummy"
        }
        fn provider(&self) -> &'static str {
            "s3"
        }
        fn public_base(&self) -> String {
            "https://x/".into()
        }
        fn put_page<'a>(
            &'a self,
            _data: Vec<u8>,
            _book_id: &'a str,
            page_no: usize,
            caption: &'a str,
        ) -> BoxFut<'a, DResult<String>> {
            self.calls
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push((page_no, caption.to_string()));
            let fid = format!("k{page_no}");
            Box::pin(async move { Ok(fid) })
        }
        fn put_pack<'a>(
            &'a self,
            _path: &'a Path,
            _book_id: &'a str,
            _title: &'a str,
        ) -> BoxFut<'a, DResult<PackRef>> {
            Box::pin(async { Err("n/a".into()) })
        }
        fn get_to<'a>(&'a self, _reference: &'a str, _dest: &'a Path) -> BoxFut<'a, DResult<u64>> {
            Box::pin(async { Err("n/a".into()) })
        }
        fn probe<'a>(&'a self) -> BoxFut<'a, (bool, Value)> {
            Box::pin(async { (true, Value::Null) })
        }
        fn usage<'a>(&'a self) -> BoxFut<'a, Usage> {
            Box::pin(async { Usage::unknown(0) })
        }
    }

    #[tokio::test]
    async fn default_put_pages_batch_loops_put_page_without_message_ids() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let d = Dummy { calls: Arc::clone(&calls) };
        let items: Vec<(usize, Vec<u8>)> = (1..=3).map(|n| (n, vec![n as u8])).collect();
        let got = d.put_pages_batch(items, "book", "标题").await.expect("batch");
        assert_eq!(got.len(), 3);
        assert!(got.iter().all(|r| r.message_id.is_none()));
        assert_eq!(got[0].file_id, "k1");
        assert_eq!(got[2].file_id, "k3");
        let seen = calls.lock().unwrap().clone();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen.iter().map(|c| c.0).collect::<Vec<_>>(), vec![1, 2, 3]);
        assert!(seen.iter().all(|c| c.1 == "标题"));
    }

    #[tokio::test]
    async fn delete_messages_counts_ok_and_not_found_as_deleted_and_keeps_failed() {
        // 批量接口回「有删不动的消息」→ 仅该批回退逐条，验证逐条的 not found / 失败精确口径
        let fake = Fake::new(vec![
            json_ok(r#"{"ok":false,"description":"Bad Request: message can't be deleted"}"#),
            json_ok(r#"{"ok":true,"result":true}"#),
            json_ok(r#"{"ok":false,"description":"Bad Request: message to delete not found"}"#),
            json_ok(r#"{"ok":false,"description":"Bad Request: message can't be deleted"}"#),
        ]);
        let c = client(fake.clone(), Arc::new(Mutex::new(Vec::new())));
        let got = c.delete_messages("-100", &[11, 12, 13, 11], 0).await;
        assert_eq!(got.deleted, 2, "成功 + not found 都算删掉");
        assert_eq!(got.failed_ids, vec![13]);
        assert_eq!(got.errors.len(), 1, "{:?}", got.errors);
        assert!(got.errors[0].contains("消息 13"), "{:?}", got.errors);
        let seen = fake.seen();
        assert_eq!(seen.len(), 4, "1 次批量失败 + 3 次去重逐条");
        assert!(seen[0].url.ends_with("/botTOKEN/deleteMessages"), "{}", seen[0].url);
        assert!(seen[1].url.ends_with("/botTOKEN/deleteMessage"), "{}", seen[1].url);
        let body = String::from_utf8_lossy(&seen[0].body);
        assert!(body.contains("chat_id=-100"), "{body}");
        // 现为批量 deleteMessages：整批 id 以 message_ids=[...] 表单提交
        assert!(body.contains("message_ids=%5B11"), "{body}");
    }

    #[tokio::test]
    async fn delete_messages_retries_429_once_after_retry_after() {
        let fake = Fake::new(vec![
            Ok(HttpResponse {
                status: 429,
                body: br#"{"ok":false,"description":"Too Many Requests: retry after 2","parameters":{"retry_after":2}}"#.to_vec(),
            }),
            json_ok(r#"{"ok":true,"result":true}"#),
        ]);
        let delays = Arc::new(Mutex::new(Vec::new()));
        let c = client(fake.clone(), delays.clone());
        let got = c.delete_messages("-100", &[21], 0).await;
        assert_eq!(got.deleted, 1);
        assert!(got.failed_ids.is_empty());
        assert_eq!(fake.seen().len(), 2, "429 最多重试一次");
        assert_eq!(*delays.lock().unwrap(), vec![2], "等 retry_after 指定的秒数");

        let fake2 = Fake::new(vec![
            Ok(HttpResponse {
                status: 429,
                body: br#"{"ok":false,"description":"Too Many Requests: retry after 3","parameters":{"retry_after":3}}"#.to_vec(),
            }),
            Ok(HttpResponse {
                status: 429,
                body: br#"{"ok":false,"description":"Too Many Requests: retry after 3","parameters":{"retry_after":3}}"#.to_vec(),
            }),
        ]);
        let delays2 = Arc::new(Mutex::new(Vec::new()));
        let c2 = client(fake2.clone(), delays2.clone());
        let got2 = c2.delete_messages("-100", &[22], 0).await;
        assert_eq!(got2.deleted, 0);
        assert_eq!(got2.failed_ids, vec![22]);
        assert_eq!(fake2.seen().len(), 2);
        assert_eq!(*delays2.lock().unwrap(), vec![3]);
        assert!(got2.errors[0].contains("限流"), "{:?}", got2.errors);
    }

    #[tokio::test]
    async fn delete_messages_250_ids_finish_in_5_batch_requests() {
        let fake = Fake::new(vec![
            json_ok(r#"{"ok":true,"result":true}"#),
            json_ok(r#"{"ok":true,"result":true}"#),
            json_ok(r#"{"ok":true,"result":true}"#),
            json_ok(r#"{"ok":true,"result":true}"#),
            json_ok(r#"{"ok":true,"result":true}"#),
        ]);
        let delays = Arc::new(Mutex::new(Vec::new()));
        let c = client(fake.clone(), delays.clone());
        let ids: Vec<u64> = (1..=250).collect();
        let got = c.delete_messages("-100", &ids, 0).await;
        assert_eq!(got.deleted, 250);
        assert!(got.failed_ids.is_empty());
        assert_eq!(fake.seen().len(), 5, "250 条应合并成 5 次批量请求而不是 250 次");
        for r in fake.seen() {
            assert!(r.url.ends_with("/botTOKEN/deleteMessages"), "{}", r.url);
            let body = String::from_utf8_lossy(&r.body);
            assert!(body.contains("message_ids=%5B"), "body={body}");
        }
        assert!(delays.lock().unwrap().is_empty(), "批量成功不应触发限流等待");
    }

    #[tokio::test]
    async fn delete_messages_aborts_fast_on_persistent_network_errors() {
        let net_err = || Err("connection timed out".to_string());
        let fake = Fake::new(vec![net_err(), net_err(), net_err(), net_err(), net_err(), net_err(), net_err(), net_err(), net_err(), net_err()]);
        let c = client(fake.clone(), Arc::new(Mutex::new(Vec::new())));
        let ids: Vec<u64> = (1..=251).collect();
        let got = c.delete_messages("-100", &ids, 0).await;
        assert_eq!(got.deleted, 0);
        assert_eq!(got.failed_ids.len(), 251, "中止时未处理的全部标 failed，绝不误清账本");
        assert!(got.errors.iter().any(|e| e.contains("已中止剩余删除")), "{:?}", got.errors);
        assert!(fake.seen().len() <= 4, "网络连不上必须快速熔断，不能逐条耗 251 次，实际请求 {} 次", fake.seen().len());
    }

    #[tokio::test]
    async fn delete_messages_progress_callback_fires_per_chunk() {
        let fake = Fake::new(vec![
            json_ok(r#"{"ok":true,"result":true}"#),
            json_ok(r#"{"ok":true,"result":true}"#),
            json_ok(r#"{"ok":true,"result":true}"#),
        ]);
        let c = client(fake, Arc::new(Mutex::new(Vec::new())));
        let snaps = Arc::new(Mutex::new(Vec::new()));
        let snaps_cb = snaps.clone();
        let cb: Arc<dyn Fn(usize, usize, usize) + Send + Sync> = Arc::new(move |d, del, f| {
            snaps_cb.lock().unwrap().push((d, del, f));
        });
        let ids: Vec<u64> = (1..=120).collect();
        let got = c.delete_messages_progress("-100", &ids, 0, Some(cb)).await;
        assert_eq!(got.deleted, 120);
        let got_snaps = snaps.lock().unwrap().clone();
        assert_eq!(got_snaps, vec![(50, 50, 0), (100, 100, 0), (120, 120, 0)], "每批都要实时上报进度");
    }
}
