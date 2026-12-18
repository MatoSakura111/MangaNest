use super::*;

impl Driver for S3Driver {
    fn key(&self) -> &str {
        &self.key
    }

    fn label(&self) -> &str {
        &self.label
    }

    fn provider(&self) -> &'static str {
        "s3"
    }

    fn prefix(&self) -> String {
        self.client.prefix.clone()
    }

    fn put_raw<'a>(&'a self, key: &'a str, data: Vec<u8>) -> BoxFut<'a, DResult<()>> {
        Box::pin(async move {
            self.client.put(key, data, "text/plain").await?;
            Ok(())
        })
    }

    fn kind(&self) -> &str {
        &self.kind
    }

    /// 出图前缀以 `/` 结尾。空 = 没配 —— 建页时必须报错，不能建出全是坏图的页。
    fn public_base(&self) -> String {
        let base = self.client.public_url.trim();
        if base.is_empty() {
            return String::new();
        }
        if base.ends_with('/') {
            base.to_string()
        } else {
            format!("{base}/")
        }
    }

    fn put_page<'a>(
        &'a self,
        data: Vec<u8>,
        book_id: &'a str,
        page_no: usize,
        _caption: &'a str,
    ) -> BoxFut<'a, DResult<String>> {
        Box::pin(async move {
            // 键是确定的 → 重传就是覆盖，不会多出一套。
            let key = self.client.obj_key(book_id, &format!("p{page_no:04}.jpg"));
            self.client.put(&key, data, "image/jpeg").await
        })
    }

    fn put_pack<'a>(
        &'a self,
        path: &'a Path,
        book_id: &'a str,
        _title: &'a str,
    ) -> BoxFut<'a, DResult<PackRef>> {
        Box::pin(async move {
            let data = std::fs::read(path).map_err(|e| format!("读不了 {}：{e}", path.display()))?;
            let size = data.len() as u64;
            // 扩展名取**含复合后缀**的那个（`x.tar.gz` 要 `.tar.gz`，不是 `.gz`），
            // 取错的话取回时按后缀分流会认不出格式。
            let text = path.to_string_lossy();
            let ext = media::arch_suffix(&text);
            let ext = if ext.is_empty() { ".zip" } else { ext };
            let kind = media::arch_kind(&text);
            let kind = if kind.is_empty() { "zip" } else { kind };
            let key = self.client.obj_key(book_id, &format!("book{ext}"));
            let ctype = if kind == "pdf" {
                "application/pdf"
            } else {
                "application/zip"
            };
            self.client.put(&key, data, ctype).await?;
            Ok(PackRef {
                file_id: key,
                size,
                kind: kind.to_string(),
            })
        })
    }

    fn get_to<'a>(
        &'a self,
        reference: &'a str,
        dest: &'a Path,
    ) -> BoxFut<'a, DResult<u64>> {
        Box::pin(async move {
            let data = self.client.get(reference).await?;
            if let Some(dir) = dest.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let tmp = format!("{}.part", dest.display());
            std::fs::write(&tmp, &data).map_err(|e| format!("写 {tmp} 失败：{e}"))?;
            std::fs::rename(&tmp, dest)
                .map_err(|e| format!("改名到 {} 失败：{e}", dest.display()))?;
            Ok(data.len() as u64)
        })
    }

    fn probe<'a>(&'a self) -> BoxFut<'a, (bool, Value)> {
        Box::pin(async move {
            let c = &self.client;
            if c.endpoint.is_empty() || c.bucket.is_empty() || c.access_key.is_empty() || c.secret_key.is_empty()
            {
                return (
                    false,
                    json!("没填全（endpoint / bucket / Access Key / Secret Key）"),
                );
            }
            // 只 list 一下：证明密钥对、桶在、区域对。
            // **不写测试对象** —— 在用户桶里留垃圾比"没验到写"更糟。
            let prefix = if c.prefix.is_empty() {
                String::new()
            } else {
                format!("{}/", c.prefix)
            };
            match c.list_prefix(&prefix, 1).await {
                Ok(got) => (
                    true,
                    json!({
                        "bucket": c.bucket,
                        "objects": got.len(),
                        "publicBase": if self.public_base().is_empty() {
                            "（没填，建不了阅读页）".to_string()
                        } else {
                            self.public_base()
                        },
                    }),
                ),
                Err(e) => (false, json!(format!("{e}（写权限要到第一次真上传才知道）"))),
            }
        })
    }

    fn usage<'a>(&'a self) -> BoxFut<'a, Usage> {
        Box::pin(async move {
            let prefix = if self.client.prefix.is_empty() {
                String::new()
            } else {
                format!("{}/", self.client.prefix)
            };
            match self.client.list_prefix(&prefix, LIST_LIMIT).await {
                Ok(rows) => Usage {
                    bytes: Some(rows.iter().map(|(_, s)| *s).sum()),
                    objects: Some(rows.len() as u64),
                    quota: self.client.quota_bytes,
                    exact: true,
                    error: String::new(),
                },
                Err(e) => Usage {
                    bytes: None,
                    objects: None,
                    quota: self.client.quota_bytes,
                    exact: false,
                    error: e,
                },
            }
        })
    }

    fn get_bytes<'a>(&'a self, reference: &'a str) -> BoxFut<'a, DResult<Vec<u8>>> {
        Box::pin(async move { self.client.get(reference).await })
    }

    fn get_range<'a>(&'a self, reference: &'a str, start: u64, len: usize) -> BoxFut<'a, DResult<Vec<u8>>> {
        Box::pin(async move { self.client.get_range(reference, start, len).await })
    }

    fn put_meta<'a>(&'a self, book_id: &'a str, data: Vec<u8>) -> BoxFut<'a, DResult<()>> {
        Box::pin(async move {
            let key = self.client.obj_key(book_id, super::super::meta::NAME);
            self.client
                .put(&key, data, "application/json; charset=utf-8")
                .await?;
            Ok(())
        })
    }

    fn get_meta<'a>(&'a self, book_id: &'a str) -> BoxFut<'a, DResult<Option<Vec<u8>>>> {
        Box::pin(async move {
            let key = self.client.obj_key(book_id, super::super::meta::NAME);
            match self.client.get(&key).await {
                Ok(b) => Ok(Some(b)),
                Err(_) => Ok(None), // 没有 / 读不到 = 不知道，不猜
            }
        })
    }

    fn list_prefix<'a>(
        &'a self,
        prefix: &'a str,
        limit: usize,
    ) -> BoxFut<'a, DResult<Vec<(String, u64)>>> {
        Box::pin(async move { self.client.list_prefix(prefix, limit).await })
    }

    fn delete<'a>(&'a self, reference: &'a str) -> BoxFut<'a, DResult<()>> {
        Box::pin(async move { self.client.delete(reference).await })
    }

    fn supports_delete(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::HttpResponse;
    use std::collections::VecDeque;
    use std::sync::Mutex;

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

    fn resp(status: u16, body: &[u8]) -> DResult<HttpResponse> {
        Ok(HttpResponse {
            status,
            body: body.to_vec(),
        })
    }

    fn fixed_clock() -> Arc<dyn Fn() -> String + Send + Sync> {
        Arc::new(|| "20231114T221320Z".to_string())
    }

    fn client(fake: Arc<Fake>) -> S3Client {
        S3Client::new(
            "https://acc.r2.cloudflarestorage.com",
            "mybucket",
            "AK",
            "SK",
            "auto",
            "mh",
            "https://pub.example.com",
            0,
            fake,
        )
        .with_clock(fixed_clock())
    }

    #[test]
    fn date_matches_unix_timestamp() {
        assert_eq!(amz_date_from_unix(0), "19700101T000000Z");
        assert_eq!(amz_date_from_unix(1_700_000_000), "20231114T221320Z");
        // 闰年 2 月 29 日
        assert_eq!(amz_date_from_unix(1_709_164_800), "20240229T000000Z");
    }

    #[tokio::test]
    async fn put_signs_with_signed_headers_and_path_style_url() {
        let fake = Fake::new(vec![resp(200, b"")]);
        let c = client(fake.clone());
        c.put("mh/123/p0001.jpg", b"jpeg".to_vec(), "image/jpeg")
            .await
            .expect("应当成功");
        let req = &fake.seen()[0];
        assert_eq!(req.method, "PUT");
        assert_eq!(
            req.url,
            "https://acc.r2.cloudflarestorage.com/mybucket/mh/123/p0001.jpg",
            "必须 path-style，且路径只编码一次"
        );
        let auth = req
            .headers
            .iter()
            .find(|(k, _)| k == "authorization")
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=AK/20231114/auto/s3/aws4_request"));
        assert!(auth.contains("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date"));
        let ct = req
            .headers
            .iter()
            .find(|(k, _)| k == "content-type")
            .map(|(_, v)| v.clone());
        assert_eq!(ct.as_deref(), Some("image/jpeg"));
        let hash = req
            .headers
            .iter()
            .find(|(k, _)| k == "x-amz-content-sha256")
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        assert_eq!(hash, sigv4::sha256_hex(b"jpeg"));
    }

    #[tokio::test]
    async fn get_head_uses_range_header() {
        let fake = Fake::new(vec![resp(206, b"HEADBYTES")]);
        let c = client(fake.clone());
        let got = c.get_head("mh/1/p0001.jpg", 9).await.expect("应当成功");
        assert_eq!(got, b"HEADBYTES");
        let req = &fake.seen()[0];
        let range = req
            .headers
            .iter()
            .find(|(k, _)| k == "range")
            .map(|(_, v)| v.clone());
        assert_eq!(range.as_deref(), Some("bytes=0-8"));
    }

    #[tokio::test]
    async fn list_follows_continuation_token_and_ignores_namespace() {
        let page1 = br#"<?xml version="1.0"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok +/1</NextContinuationToken>
  <Contents><Key>mh/1/p0001.jpg</Key><Size>10</Size></Contents>
  <Contents><Key>mh/1/p0002.jpg</Key><Size>20</Size></Contents>
</ListBucketResult>"#;
        let page2 = br#"<?xml version="1.0"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>false</IsTruncated>
  <Contents><Key>mh/2/book.zip</Key><Size>30</Size></Contents>
</ListBucketResult>"#;
        let fake = Fake::new(vec![resp(200, page1), resp(200, page2)]);
        let c = client(fake.clone());
        let got = c.list_prefix("mh/", 100).await.expect("应当成功");
        assert_eq!(
            got,
            vec![
                ("mh/1/p0001.jpg".to_string(), 10),
                ("mh/1/p0002.jpg".to_string(), 20),
                ("mh/2/book.zip".to_string(), 30),
            ]
        );
        let reqs = fake.seen();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].url.contains("list-type=2"));
        assert!(reqs[0].url.contains("prefix=mh%2F"));
        assert!(
            reqs[1].url.contains("continuation-token=tok%20%2B%2F1"),
            "token 要编码：{}",
            reqs[1].url
        );
    }

    #[tokio::test]
    async fn error_xml_becomes_a_sentence() {
        let fake = Fake::new(vec![resp(
            403,
            br#"<Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match</Message></Error>"#,
        )]);
        let c = client(fake);
        let err = c.put("k", b"x".to_vec(), "text/plain").await.expect_err("必须报错");
        assert!(err.contains("HTTP 403"), "{err}");
        assert!(err.contains("密钥不对"), "要把 SignatureDoesNotMatch 翻成人话：{err}");
    }

    #[tokio::test]
    async fn delete_404_is_idempotent_ok() {
        let fake = Fake::new(vec![resp(204, b"")]);
        let c = client(fake.clone());
        c.delete("gone").await.expect("S3 删不存在的对象回 204");
        assert_eq!(fake.seen()[0].method, "DELETE");
    }

    #[tokio::test]
    async fn put_page_key_is_stable() {
        let fake = Fake::new(vec![resp(200, b"")]);
        let c = client(fake.clone());
        c.put("mh/999/p0007.jpg", b"x".to_vec(), "image/jpeg")
            .await
            .unwrap();
        assert!(fake.seen()[0].url.ends_with("/mybucket/mh/999/p0007.jpg"));
    }

    fn driver(fake: Arc<Fake>) -> S3Driver {
        let mut row = Map::new();
        row.insert("key".into(), json!("r2"));
        row.insert("label".into(), json!("R2"));
        row.insert("endpoint".into(), json!("https://acc.r2.cloudflarestorage.com"));
        row.insert("bucket".into(), json!("b"));
        row.insert("accessKey".into(), json!("AK"));
        row.insert("secretKey".into(), json!("SK"));
        row.insert("prefix".into(), json!("mh"));
        row.insert("publicBase".into(), json!("https://pub.example.com"));
        let mut d = S3Driver::from_row(&row, fake).unwrap();
        let c = S3Client::new(
            &d.client.endpoint,
            &d.client.bucket,
            &d.client.access_key,
            &d.client.secret_key,
            &d.client.region,
            &d.client.prefix,
            &d.client.public_url,
            0,
            d.client.transport.clone(),
        )
        .with_clock(fixed_clock());
        d.client = Arc::new(c);
        d
    }

    #[test]
    fn public_base_gets_exactly_one_slash() {
        let mk = |pb: &str| {
            let mut row = Map::new();
            row.insert("publicBase".into(), json!(pb));
            S3Driver::from_row(&row, Fake::new(Vec::new())).unwrap()
        };
        assert_eq!(
            mk("https://pub.example.com").public_base(),
            "https://pub.example.com/"
        );
        assert_eq!(
            mk("https://pub.example.com/").public_base(),
            "https://pub.example.com/"
        );
        assert_eq!(mk("").public_base(), "", "没配就是没配");
    }

    #[tokio::test]
    async fn put_pack_uses_full_archive_suffix() {
        let fake = Fake::new(vec![resp(200, b"")]);
        let d = driver(fake.clone());
        let dir = std::env::temp_dir().join(format!("mh-s3-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("book.tar.gz");
        std::fs::write(&f, b"PK").unwrap();
        let got = d.put_pack(&f, "123", "标题").await.expect("应当成功");
        assert_eq!(got.file_id, "mh/123/book.tar.gz", "复合后缀不能被截成 .gz");
        assert_eq!(got.kind, "tar");
        assert!(fake.seen()[0].url.ends_with("/mh/123/book.tar.gz"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn probe_lists_and_never_writes() {
        let fake = Fake::new(vec![resp(
            200,
            br#"<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated><Contents><Key>mh/1/p0001.jpg</Key><Size>5</Size></Contents></ListBucketResult>"#,
        )]);
        let d = driver(fake.clone());
        let (ok, info) = d.probe().await;
        assert!(ok, "{info}");
        let reqs = fake.seen();
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].method, "GET", "探活只许读，不许在用户桶里留垃圾");
    }

    #[tokio::test]
    async fn probe_reports_incomplete_fields() {
        let d = S3Driver::from_row(&Map::new(), Fake::new(Vec::new())).unwrap();
        let (ok, info) = d.probe().await;
        assert!(!ok);
        assert!(info.as_str().unwrap_or("").contains("没填全"), "{info}");
    }

    #[test]
    fn r2_endpoint_forces_auto_region() {
        let c = S3Client::new(
            "https://x.r2.cloudflarestorage.com",
            "b",
            "a",
            "s",
            "us-west-004",
            "mh",
            "",
            0,
            Fake::new(Vec::new()),
        );
        assert_eq!(c.region, "auto");
    }
}

