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
}

