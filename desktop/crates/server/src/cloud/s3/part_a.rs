use super::*;

#[derive(Debug, Clone)]
pub enum PutError {
    Conflict,
    Other(String),
}

/// 单次 PUT 的上限（S3 单请求 5GB）。超过就老实报错，别静默截断。
pub(super) const MAX_PUT: u64 = 5 * 1024 * 1024 * 1024;

/// 一次清单最多列多少个对象（1000 一批）。
pub const LIST_LIMIT: usize = 50_000;

/// R2 认的区域。填别的（比如 B2 的 `us-west-004`）会直接 `InvalidRegionName`。
pub(super) const R2_REGIONS: &[&str] = &["auto", "wnam", "enam", "weur", "eeur", "apac"];

/// `YYYYMMDDTHHMMSSZ`。`std` 没有日期格式化，这里是 Howard Hinnant 的
/// `civil_from_days`（纯整数、无时区表、不会因为本地时区把签名算错）。
pub fn amz_date_from_unix(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (y, m, d) = mh_core::clock::civil_from_days(days);
    format!(
        "{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

pub fn amz_date_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    amz_date_from_unix(secs)
}

pub(super) fn xml_error(raw: &[u8]) -> String {
    let code = xml::text(raw, "Code");
    let msg = xml::text(raw, "Message");
    match code.as_str() {
        "SignatureDoesNotMatch" => {
            let m = if msg.is_empty() { code.clone() } else { msg };
            format!("{m}（密钥不对，或区域填错了）")
        }
        "InvalidAccessKeyId" | "AccessDenied" => {
            let m = if msg.is_empty() { code.clone() } else { msg };
            format!("{m}（Access Key 没权限或已失效）")
        }
        "NoSuchBucket" => {
            let m = if msg.is_empty() { code.clone() } else { msg };
            format!("{m}（桶名不对，或者桶不在这个 endpoint 上）")
        }
        "" => {
            let head = String::from_utf8_lossy(&raw[..raw.len().min(200)]).to_string();
            if msg.is_empty() { head } else { msg }
        }
        _ => format!("{code}：{msg}"),
    }
}

/// 一个桶。既是客户端（put/get/list），也是上层认的那个 driver。
pub struct S3Client {
    pub endpoint: String,
    pub bucket: String,
    pub(super) access_key: String,
    pub(super) secret_key: String,
    pub region: String,
    pub prefix: String,
    pub public_url: String,
    pub quota_bytes: u64,
    pub(super) transport: Arc<dyn Transport>,
    pub(super) now: Arc<dyn Fn() -> String + Send + Sync>,
}

impl S3Client {
    pub fn new(
        endpoint: &str,
        bucket: &str,
        access_key: &str,
        secret_key: &str,
        region: &str,
        prefix: &str,
        public_url: &str,
        quota_bytes: u64,
        transport: Arc<dyn Transport>,
    ) -> Self {
        let endpoint = endpoint.trim().trim_end_matches('/').to_string();
        let mut region = region.trim().to_string();
        if region.is_empty() {
            region = "auto".to_string();
        }
        // 模板切换最容易带错这一项：从 B2 抄来的 us-west-004 会让每次请求都回
        // InvalidRegionName，看起来像密钥坏了。
        if endpoint.contains("r2.cloudflarestorage.com") && !R2_REGIONS.contains(&region.as_str()) {
            tracing::warn!(region, "R2 endpoint 配了非 R2 区域名，按 auto 处理");
            region = "auto".to_string();
        }
        let prefix = prefix.trim().trim_matches('/').to_string();
        Self {
            endpoint,
            bucket: bucket.trim().trim_matches('/').to_string(),
            access_key: access_key.trim().to_string(),
            secret_key: secret_key.trim().to_string(),
            region,
            prefix: if prefix.is_empty() { "mh".to_string() } else { prefix },
            public_url: public_url.trim().to_string(),
            quota_bytes,
            transport,
            now: Arc::new(amz_date_now),
        }
    }

    /// 测试注入固定时间（签名的期望值才能钉死）。
    pub fn with_clock(mut self, f: Arc<dyn Fn() -> String + Send + Sync>) -> Self {
        self.now = f;
        self
    }

    pub(super) fn url_for(&self, key: &str) -> DResult<String> {
        if self.endpoint.is_empty() {
            return Err("这个库没填 endpoint".to_string());
        }
        if self.bucket.is_empty() {
            return Err("这个库没填 bucket".to_string());
        }
        let base = format!("{}/{}", self.endpoint, self.bucket);
        if key.is_empty() {
            Ok(base)
        } else {
            Ok(format!("{base}/{}", sigv4::uri_encode(key, true)))
        }
    }

    pub(super) async fn send(
        &self,
        method: &str,
        key: &str,
        body: Vec<u8>,
        content_type: &str,
        query: &[(String, String)],
        extra: &[(String, String)],
    ) -> DResult<HttpResponseWithHeaders> {
        let url = self.url_for(key)?;
        let mut headers: Vec<(String, String)> = Vec::new();
        if !content_type.is_empty() {
            headers.push(("content-type".to_string(), content_type.to_string()));
        }
        for (k, v) in extra {
            headers.push((k.to_lowercase(), v.to_string()));
        }
        let payload_hash = if body.is_empty() {
            sigv4::EMPTY_SHA256.to_string()
        } else {
            sigv4::sha256_hex(&body)
        };
        let amz_date = (self.now)();
        let signed = sigv4::sign_v4(&SignInput {
            method,
            url: &url,
            headers: &headers,
            payload_hash: &payload_hash,
            access_key: &self.access_key,
            secret_key: &self.secret_key,
            region: &self.region,
            amz_date: &amz_date,
            query,
        })
        .ok_or_else(|| format!("签名失败：endpoint 不是合法 URL（{}）", self.endpoint))?;
        headers.push(("authorization".into(), signed.authorization));
        headers.push(("x-amz-date".into(), signed.amz_date));
        headers.push(("x-amz-content-sha256".into(), signed.payload_hash));

        let mut full = url;
        if !query.is_empty() {
            full.push('?');
            full.push_str(&sigv4::canonical_query(query));
        }
        self.transport
            .send_ex(HttpRequest {
                method: method.to_string(),
                url: full,
                headers,
                body,
            })
            .await
    }

    /// 仅取对象 ETag（404 返回 `Ok(None)`）。
    pub async fn head_etag(&self, key: &str) -> DResult<Option<String>> {
        let resp = self.send("HEAD", key, Vec::new(), "", &[], &[]).await?;
        if resp.status == 404 {
            return Ok(None);
        }
        if resp.status != 200 {
            return Err(format!("检查 {key} 版本失败（HTTP {}）", resp.status));
        }
        Ok(Some(resp.header("etag").unwrap_or("").to_string()))
    }

    /// 取对象字节及 ETag（404 返回 `Ok(None)`）。
    pub async fn get_with_etag(&self, key: &str) -> DResult<Option<(Vec<u8>, String)>> {
        let resp = self.send("GET", key, Vec::new(), "", &[], &[]).await?;
        if resp.status == 404 {
            return Ok(None);
        }
        if resp.status != 200 {
            return Err(format!(
                "下载 {key} 失败（HTTP {}）：{}",
                resp.status,
                xml_error(&resp.body)
            ));
        }
        let etag = resp.header("etag").unwrap_or("").to_string();
        Ok(Some((resp.body, etag)))
    }

    /// 条件上传（`If-Match` / `If-None-Match` 乐观锁），成功返回新 `ETag`。
    pub async fn put_conditional(
        &self,
        key: &str,
        data: Vec<u8>,
        content_type: &str,
        if_match: Option<&str>,
    ) -> Result<String, PutError> {
        if data.is_empty() {
            return Err(PutError::Other(format!("空对象，不发：{key}")));
        }
        if data.len() as u64 > MAX_PUT {
            return Err(PutError::Other("单个对象超过 5GB，S3 单请求放不下".to_string()));
        }
        let mut extra = Vec::new();
        if let Some(tag) = if_match {
            let t = tag.trim();
            if !t.is_empty() {
                extra.push(("if-match".to_string(), t.to_string()));
            }
        }
        let resp = self
            .send("PUT", key, data, content_type, &[], &extra)
            .await
            .map_err(PutError::Other)?;
        if resp.status == 412 || resp.status == 409 {
            return Err(PutError::Conflict);
        }
        if resp.status != 200 && resp.status != 201 {
            return Err(PutError::Other(format!(
                "上传 {key} 失败（HTTP {}）：{}",
                resp.status,
                xml_error(&resp.body)
            )));
        }
        Ok(resp.header("etag").unwrap_or("").to_string())
    }

    pub async fn put(&self, key: &str, data: Vec<u8>, content_type: &str) -> DResult<String> {
        if data.is_empty() {
            return Err(format!("空对象，不发：{key}"));
        }
        if data.len() as u64 > MAX_PUT {
            return Err("单个对象超过 5GB，S3 单请求放不下".to_string());
        }
        let resp = self
            .send("PUT", key, data, content_type, &[], &[])
            .await?;
        if resp.status != 200 && resp.status != 201 {
            return Err(format!(
                "上传 {key} 失败（HTTP {}）：{}",
                resp.status,
                xml_error(&resp.body)
            ));
        }
        Ok(key.to_string())
    }

    pub async fn get(&self, key: &str) -> DResult<Vec<u8>> {
        let resp = self.send("GET", key, Vec::new(), "", &[], &[]).await?;
        if resp.status == 404 {
            return Err(format!("云端没有这个对象：{key}"));
        }
        if resp.status != 200 {
            return Err(format!(
                "下载 {key} 失败（HTTP {}）：{}",
                resp.status,
                xml_error(&resp.body)
            ));
        }
        Ok(resp.body)
    }

    /// 只取前 n 字节（Range）。**读图片宽高用**：整张 600KB，头部 64KB 就够。
    pub async fn get_head(&self, key: &str, n: usize) -> DResult<Vec<u8>> {
        let n = n.max(1);
        let extra = vec![("range".to_string(), format!("bytes=0-{}", n - 1))];
        let resp = self
            .send("GET", key, Vec::new(), "", &[], &extra)
            .await?;
        if resp.status != 200 && resp.status != 206 {
            return Ok(Vec::new());
        }
        Ok(resp.body)
    }

    /// 按 Range 取一段。服务端不支持时可能回 200 + 整份，调用方要按长度判断。
    pub async fn get_range(&self, key: &str, start: u64, len: usize) -> DResult<Vec<u8>> {
        let len = len.max(1) as u64;
        let extra = vec![(
            "range".to_string(),
            format!("bytes={start}-{}", start.saturating_add(len).saturating_sub(1)),
        )];
        let resp = self.send("GET", key, Vec::new(), "", &[], &extra).await?;
        if resp.status != 200 && resp.status != 206 {
            return Err(format!(
                "取 {key} 失败（HTTP {}）：{}",
                resp.status,
                xml_error(&resp.body)
            ));
        }
        Ok(resp.body)
    }

    pub async fn delete(&self, key: &str) -> DResult<()> {
        let resp = self.send("DELETE", key, Vec::new(), "", &[], &[]).await?;
        // S3 删不存在的对象也回 204（幂等），不算错
        if resp.status != 200 && resp.status != 204 {
            return Err(format!(
                "删除 {key} 失败（HTTP {}）：{}",
                resp.status,
                xml_error(&resp.body)
            ));
        }
        Ok(())
    }

    /// 列对象，返回 `[(key, size)]`。分页 1000 一批。
    ///
    /// 这是唯一能**真**知道桶里占了多少的办法 —— S3 没有「查账户已用空间」的接口。
    pub async fn list_prefix(&self, prefix: &str, limit: usize) -> DResult<Vec<(String, u64)>> {
        let limit = limit.min(LIST_LIMIT);
        let mut out: Vec<(String, u64)> = Vec::new();
        let mut token = String::new();
        loop {
            let mut q: Vec<(String, String)> = vec![
                ("list-type".into(), "2".into()),
                ("prefix".into(), prefix.to_string()),
                ("max-keys".into(), "1000".into()),
            ];
            if !token.is_empty() {
                q.push(("continuation-token".into(), token.clone()));
            }
            let resp = self
                .send("GET", "", Vec::new(), "", &q, &[])
                .await?;
            if resp.status != 200 {
                return Err(format!(
                    "列目录失败（HTTP {}）：{}",
                    resp.status,
                    xml_error(&resp.body)
                ));
            }
            for block in xml::blocks(&resp.body, "Contents") {
                let key = xml::text_of(block, "Key");
                if key.is_empty() {
                    continue;
                }
                let size = xml::text_of(block, "Size").parse::<u64>().unwrap_or(0);
                out.push((key, size));
            }
            let truncated = xml::text(&resp.body, "IsTruncated").eq_ignore_ascii_case("true");
            token = xml::text(&resp.body, "NextContinuationToken");
            if !truncated || token.is_empty() || out.len() >= limit {
                break;
            }
        }
        out.truncate(limit);
        Ok(out)
    }

    pub(super) fn obj_key(&self, book_id: &str, name: &str) -> String {
        if self.prefix.is_empty() {
            format!("{book_id}/{name}")
        } else {
            format!("{}/{}/{}", self.prefix, book_id, name)
        }
    }
}

/// 一个 S3 桶（上层认的那个 driver）。
pub struct S3Driver {
    pub(super) key: String,
    pub(super) label: String,
    pub(super) kind: String,
    pub(super) client: Arc<S3Client>,
}

impl S3Driver {
    pub fn from_row(row: &Map<String, Value>, transport: Arc<dyn Transport>) -> DResult<Self> {
        let ak = row
            .get("accessKey")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let sk = row
            .get("secretKey")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        Self::from_row_keys(row, transport, &ak, &sk)
    }

    /// 显式给密钥（R2 的账号 Token 推出来的那一对走这里）。
    pub fn from_row_keys(
        row: &Map<String, Value>,
        transport: Arc<dyn Transport>,
        access_key: &str,
        secret_key: &str,
    ) -> DResult<Self> {
        let sv = |k: &str| {
            row.get(k)
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let quota = row
            .get("quotaGB")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .max(0.0);
        let client = S3Client::new(
            &sv("endpoint"),
            &sv("bucket"),
            access_key,
            secret_key,
            &sv("region"),
            &sv("prefix"),
            &sv("publicBase"),
            (quota * 1024.0 * 1024.0 * 1024.0) as u64,
            transport,
        );
        let key = {
            let k = sv("key");
            if k.is_empty() { "s3".to_string() } else { k }
        };
        Ok(Self {
            label: {
                let l = sv("label");
                if l.is_empty() { key.clone() } else { l }
            },
            key,
            kind: {
                let k = sv("kind");
                if k.is_empty() { "pages".to_string() } else { k }
            },
            client: Arc::new(client),
        })
    }

    pub fn client(&self) -> &Arc<S3Client> {
        &self.client
    }
}

