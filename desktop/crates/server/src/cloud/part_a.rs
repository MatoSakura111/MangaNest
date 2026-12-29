use super::*;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub type DResult<T> = Result<T, String>;

/// 一次 HTTP 请求（不含任何"云端语义"）。
#[derive(Clone)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// 带响应头的 HTTP 回包（ETag / 乐观锁同步路径用）。
#[derive(Clone)]
pub struct HttpResponseWithHeaders {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponseWithHeaders {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// HTTP 传输层。可注入 —— 这是「不联网也能把上传全流程测完」的唯一前提。
pub trait Transport: Send + Sync {
    fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>>;

    fn send_ex<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponseWithHeaders>> {
        Box::pin(async move {
            let r = self.send(req).await?;
            Ok(HttpResponseWithHeaders {
                status: r.status,
                headers: Vec::new(),
                body: r.body,
            })
        })
    }
}

/// 真网络。
///
/// 与现版 `s3.HttpTransport` / `tg.HttpTransport` 的口径一致：
/// - UA 必须像正常客户端：Cloudflare 的浏览器签名封禁会把
///   `reqwest/x.y` 直接判 403（`error code: 1010`），r2.dev 那条公开地址会中招。
/// - **连不上就说连不上**，把 host 写进错误里 —— 否则用户只看到「失败」两个字。
pub struct ReqwestTransport {
    pub(super) client: reqwest::Client,
    pub(super) ua: String,
    pub(super) proxy: String,
}

fn client_pool() -> &'static std::sync::Mutex<std::collections::HashMap<(String, u64), reqwest::Client>>
{
    static POOL: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<(String, u64), reqwest::Client>>,
    > = std::sync::OnceLock::new();
    POOL.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn build_pooled_client(proxy: &str, timeout_secs: u64) -> reqwest::Client {
    let mut b = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(timeout_secs.min(15)))
        .tcp_nodelay(true)
        .pool_max_idle_per_host(16)
        .pool_idle_timeout(Duration::from_secs(90));
    if !proxy.is_empty() {
        match reqwest::Proxy::all(proxy) {
            Ok(p) => {
                let p = p.no_proxy(reqwest::NoProxy::from_string(
                    "127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16",
                ));
                b = b.proxy(p);
            }
            Err(e) => tracing::warn!(proxy, error = %e, "代理地址无效，本次直连"),
        }
    }
    b.build().unwrap_or_default()
}

/// 清空云端 HTTP 客户端池（配置 httpProxy 变更时调用，见 NET-05）。
pub fn clear_client_pool() {
    client_pool()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

impl ReqwestTransport {
    pub fn new(proxy: &str, timeout_secs: u64) -> Self {
        let proxy = proxy.trim().to_string();
        let timeout = timeout_secs.max(5);
        let key = (proxy.clone(), timeout);
        let cached = client_pool()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned();
        let client = match cached {
            Some(c) => c,
            None => {
                let c = build_pooled_client(&proxy, timeout);
                let mut pool = client_pool().lock().unwrap_or_else(|e| e.into_inner());
                if pool.len() > 32 {
                    pool.clear();
                }
                pool.entry(key).or_insert(c).clone()
            }
        };
        Self {
            client,
            ua: format!("MangaNest/{}+rust", mh_core::APP_VERSION),
            proxy,
        }
    }
}

impl ReqwestTransport {
    pub(super) async fn execute(&self, req: HttpRequest) -> DResult<HttpResponseWithHeaders> {
        let method = reqwest::Method::from_bytes(req.method.as_bytes())
            .map_err(|e| format!("非法 HTTP 方法 {}：{e}", req.method))?;
        let mut rb = self.client.request(method, &req.url);
        for (k, v) in &req.headers {
            rb = rb.header(k.as_str(), v.as_str());
        }
        if !req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("user-agent")) {
            rb = rb.header("user-agent", &self.ua);
        }
        if !req.body.is_empty() {
            rb = rb.body(req.body);
        }
        let host = host_of(&req.url).to_string();
        // ⚠ **错误里绝不能带 URL**：Telegram 的 URL 里就是 bot token，
        //    S3 的 URL 里是对象键。`without_url()` 把这一段摘掉 ——
        //    否则一句"连不上"就把用户的密钥打进了界面和日志。
        let resp = rb.send().await.map_err(|e| {
            if e.is_connect() {
                proxy::note_connect_error(&self.proxy);
            }
            let kind = if e.is_timeout() { "超时" } else { "连接失败" };
            format!("连不上 {host}：{kind}（{}）", e.without_url())
        })?;
        let status = resp.status().as_u16();
        let headers: Vec<(String, String)> = resp
            .headers()
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|val| (k.as_str().to_lowercase(), val.to_string()))
            })
            .collect();
        let body = resp
            .bytes()
            .await
            .map_err(|e| format!("读 {host} 的响应失败：{e}"))?
            .to_vec();
        Ok(HttpResponseWithHeaders {
            status,
            headers,
            body,
        })
    }
}

impl Transport for ReqwestTransport {
    fn send<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponse>> {
        Box::pin(async move {
            let r = self.execute(req).await?;
            Ok(HttpResponse {
                status: r.status,
                body: r.body,
            })
        })
    }

    fn send_ex<'a>(&'a self, req: HttpRequest) -> BoxFut<'a, DResult<HttpResponseWithHeaders>> {
        Box::pin(async move { self.execute(req).await })
    }
}

/// 传一包的结果（引用 / 字节数 / 类型）。
#[derive(Debug, Clone)]
pub struct PackRef {
    pub file_id: String,
    pub size: u64,
    /// `zip` / `pdf`（判据是**原文件后缀**，不是上传后的对象名）
    pub kind: String,
}

/// 用量。`bytes/objects` 为 `None` = **不知道**，不是 0。
#[derive(Debug, Clone, Default)]
pub struct Usage {
    pub bytes: Option<u64>,
    pub objects: Option<u64>,
    pub quota: u64,
    pub exact: bool,
    pub error: String,
}

impl Usage {
    pub fn unknown(quota: u64) -> Self {
        Self {
            bytes: None,
            objects: None,
            quota,
            exact: false,
            error: String::new(),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "bytes": self.bytes,
            "objects": self.objects,
            "quota": self.quota,
            "exact": self.exact,
            "error": self.error,
        })
    }
}

/// 一页上传后的引用与可选消息 ID（TG 有 message_id，S3 恒 None）。
#[derive(Clone, Debug)]
pub struct PageUploadRef {
    pub file_id: String,
    pub message_id: Option<u64>,
}

/// 一个云端库。五种动作 + 三个"物理上可能没有"的能力。
pub trait Driver: Send + Sync {
    fn key(&self) -> &str;
    fn label(&self) -> &str;
    /// `telegram` / `s3`
    fn provider(&self) -> &'static str;
    /// `pages` / `files`
    fn kind(&self) -> &str {
        "pages"
    }
    /// Telegram 频道 ID；S3 恒空（S3 没有频道，这一条不是"忘了实现"）
    fn channel(&self) -> &str {
        ""
    }

    /// 出图前缀。**空串 = 没配** —— 建阅读页时必须报错，不能建出一页坏图。
    fn public_base(&self) -> String;

    /// Telegram 的客户端（自检要问 getChat / getChatMember）。
    /// S3 库恒 `None` —— 它不是"忘了实现"，S3 没有频道。
    fn tg_client(&self) -> Option<Arc<tg::TgClient>> {
        None
    }

    /// 对象前缀（S3 库才有；Telegram 恒空）。
    fn prefix(&self) -> String {
        String::new()
    }

    /// 原样写一个对象。**只给自检的"桶读写"用** —— 传一个唯一键、写完立刻删。
    /// 默认不支持：Telegram 没有"随便写一个对象"这种能力，硬编一个会污染频道。
    fn put_raw<'a>(&'a self, _key: &'a str, _data: Vec<u8>) -> BoxFut<'a, DResult<()>> {
        Box::pin(async move { Err("这个库不支持写测试对象".to_string()) })
    }

    /// 引用 → 公网地址。
    fn url(&self, reference: &str) -> String {
        let base = self.public_base();
        if base.is_empty() {
            String::new()
        } else {
            format!("{base}{reference}")
        }
    }

    fn put_page<'a>(
        &'a self,
        data: Vec<u8>,
        book_id: &'a str,
        page_no: usize,
        caption: &'a str,
    ) -> BoxFut<'a, DResult<String>>;

    /// 批量上传页（按页号升序，长度 1..=10）。默认逐页串行调用 `put_page`，
    /// 对象存储无需额外实现；Telegram 覆写为相册上传。
    fn put_pages_batch<'a>(
        &'a self,
        items: Vec<(usize, Vec<u8>)>,
        book_id: &'a str,
        caption: &'a str,
    ) -> BoxFut<'a, DResult<Vec<PageUploadRef>>>
    where
        Self: Sync,
    {
        Box::pin(async move {
            let mut out = Vec::with_capacity(items.len());
            for (no, data) in items {
                let fid = self.put_page(data, book_id, no, caption).await?;
                if fid.is_empty() {
                    return Err("put_page 返回空引用".into());
                }
                out.push(PageUploadRef {
                    file_id: fid,
                    message_id: None,
                });
            }
            Ok(out)
        })
    }

    fn put_pack<'a>(
        &'a self,
        path: &'a std::path::Path,
        book_id: &'a str,
        title: &'a str,
    ) -> BoxFut<'a, DResult<PackRef>>;

    fn get_to<'a>(&'a self, reference: &'a str, dest: &'a std::path::Path)
        -> BoxFut<'a, DResult<u64>>;

    /// 探活。**只读** —— 不在用户桶/频道里留测试对象。
    fn probe<'a>(&'a self) -> BoxFut<'a, (bool, Value)>;

    fn usage<'a>(&'a self) -> BoxFut<'a, Usage>;

    /// 列对象。Telegram 明确报不支持（"不知道" ≠ "没有"）。
    fn list_prefix<'a>(&'a self, prefix: &'a str, limit: usize) -> BoxFut<'a, DResult<Vec<(String, u64)>>> {
        let _ = (prefix, limit);
        let key = self.key().to_string();
        Box::pin(async move { Err(format!("库「{key}」不支持列目录（Telegram 频道列不出历史消息）")) })
    }

    /// 按引用取整份字节（中转/取回/读封面用）。
    fn get_bytes<'a>(&'a self, reference: &'a str) -> BoxFut<'a, DResult<Vec<u8>>> {
        let _ = reference;
        let key = self.key().to_string();
        Box::pin(async move { Err(format!("库「{key}」不支持直接取字节")) })
    }

    /// 按 Range 取一段（封面只要开头几十 KB，别为了一张图下 28MB）。
    fn get_range<'a>(&'a self, reference: &'a str, start: u64, len: usize) -> BoxFut<'a, DResult<Vec<u8>>> {
        let _ = (reference, start, len);
        let key = self.key().to_string();
        Box::pin(async move { Err(format!("库「{key}」不支持 Range 读取")) })
    }

    /// 写/读书名清单 `<prefix>/<书id>/mh.json`。
    ///
    /// 只有对象存储有"对象目录"这个概念；Telegram 没有 —— 读回 `None`（= 不知道），
    /// 写回明确的错误。**别装作写了**（现版 `cloudmeta.put` 的注释）。
    fn put_meta<'a>(&'a self, book_id: &'a str, data: Vec<u8>) -> BoxFut<'a, DResult<()>> {
        let _ = (book_id, data);
        let key = self.key().to_string();
        Box::pin(async move { Err(format!("库「{key}」没有对象目录，存不了清单")) })
    }

    fn get_meta<'a>(&'a self, book_id: &'a str) -> BoxFut<'a, DResult<Option<Vec<u8>>>> {
        let _ = book_id;
        Box::pin(async { Ok(None) })
    }

    /// 删对象。Telegram 没有删除接口。
    fn delete<'a>(&'a self, reference: &'a str) -> BoxFut<'a, DResult<()>> {
        let _ = reference;
        let key = self.key().to_string();
        Box::pin(async move { Err(format!("库「{key}」删不掉对象（Telegram 没有删除接口）")) })
    }

    fn supports_delete(&self) -> bool {
        false
    }

}

/// 配置里的库列表（已规整；**密钥是明文** —— `Store` 在内存里就是明文）。
pub fn rows(cfg: &Map<String, Value>) -> Vec<Map<String, Value>> {
    mh_core::store::normalize_stores(cfg)
}

/// 默认库的 key（与 `Store::default_store` 同一个口径，但这里不依赖 Store 实例）。
/// 未显式设置（或旧值指向不存在的库）时，优先选 S3 兼容桶里的 R2（key = r2），
/// 没有 R2 就取第一个 S3 库；只有 Telegram 时才退回第一个库。
pub fn default_key(cfg: &Map<String, Value>) -> String {
    let rows = rows(cfg);
    let want = s(cfg.get("defaultStore"));
    if !want.is_empty() && rows.iter().any(|r| s(r.get("key")) == want) {
        return want;
    }
    if let Some(r) = rows
        .iter()
        .find(|r| s(r.get("provider")) == "s3" && s(r.get("key")) == "r2")
    {
        return s(r.get("key"));
    }
    if let Some(r) = rows.iter().find(|r| s(r.get("provider")) == "s3") {
        return s(r.get("key"));
    }
    rows.first()
        .map(|r| s(r.get("key")))
        .unwrap_or_else(|| "main".to_string())
}

pub(super) fn pick_row(cfg: &Map<String, Value>, key: &str) -> DResult<Map<String, Value>> {
    let rows = rows(cfg);
    if rows.is_empty() {
        return Err("还没配云端库（设置页「多仓库」里加一条）".to_string());
    }
    let key = key.trim();
    if key.is_empty() {
        let want = default_key(cfg);
        return rows
            .into_iter()
            .find(|r| s(r.get("key")) == want)
            .ok_or_else(|| "默认库不存在（设置页「多仓库」里检查一下）".to_string());
    }
    // **点名的库不存在就报错，不许退回默认库**：拿错库去测会回「通了」，
    // 假绿比不测更坏（现版 h_store_probe 的注释）。
    rows.into_iter()
        .find(|r| s(r.get("key")) == key)
        .ok_or_else(|| format!("没有这个库：{key}（先点「保存库设置」）"))
}

/// 造一个驱动。`transport` 为 `None` 时按配置里的 `httpProxy` 造真网络。
///
/// **是 async**：R2 那条路要先用账号 Token 换 S3 密钥（一次 `/user/tokens/verify`），
/// 换密钥是网络调用，这里必须 await。
pub async fn driver_for(cfg: &Map<String, Value>, key: &str) -> DResult<Arc<dyn Driver>> {
    driver_with(cfg, key, None).await
}

/// 测试用入口：注入传输层。
pub async fn driver_with(
    cfg: &Map<String, Value>,
    key: &str,
    transport: Option<Arc<dyn Transport>>,
) -> DResult<Arc<dyn Driver>> {
    let row = pick_row(cfg, key)?;
    let provider = s(row.get("provider"));
    // 真网络才需要探路（注入的假传输不该触发任何探测）。
    let route = if transport.is_none() {
        Some(proxy::resolve(&s(cfg.get("httpProxy"))).await)
    } else {
        None
    };
    let tr: Arc<dyn Transport> = match transport {
        Some(t) => t,
        None => {
            let route = route.clone().unwrap_or_else(|| proxy::Resolved {
                proxy: String::new(),
                source: String::new(),
            });
            tracing::debug!(source = %route.source, proxy = %route.proxy, "云端出网路由");
            if provider == "s3" {
                Arc::new(ReqwestTransport::new(&route.proxy, 120))
            } else {
                Arc::new(ReqwestTransport::new(&route.proxy, 60))
            }
        }
    };
    if provider == "s3" {
        let (ak, sk, _exp) = resolve_s3_keys(&row, tr.as_ref()).await?;
        Ok(Arc::new(s3::S3Driver::from_row_keys(&row, tr, &ak, &sk)?))
    } else {
        Ok(Arc::new(tg::TgDriver::from_row(cfg, &row, tr)?))
    }
}

/// R2 的密钥解析：用户很可能只填了 Cloudflare Token（控制台那一步太绕）。
///
/// 判据照搬现版 `api_context.driver`：**有 cfToken + cfAccount、且 Access Key
/// 不是 32 位** → 拿 Token 现推。推不出来就报错，别拿一对空密钥去撞签名。
pub(super) async fn resolve_s3_keys(
    row: &Map<String, Value>,
    transport: &dyn Transport,
) -> DResult<(String, String, String)> {
    let ak = s(row.get("accessKey"));
    let sk = s(row.get("secretKey"));
    let tok = s(row.get("cfToken"));
    let acc = s(row.get("cfAccount"));
    if !tok.is_empty() && !acc.is_empty() && ak.chars().count() != 32 {
        let (a, b, exp) = cfr2::s3_keys(&acc, &tok, transport).await?;
        return Ok((a, b, exp));
    }
    Ok((ak, sk, String::new()))
}

/// 一本书该进哪个库：按「分类 → 库」规则，没规则的走默认库。
///
/// 在**入队那一刻**定下来并钉进队列项 —— 传到一半改规则不会把剩下的页
/// 送去另一个库（那样这本书就永远读不全了）。
pub fn store_for_path(cfg: &Map<String, Value>, path: &str) -> String {
    let def = default_key(cfg);
    let root = s(cfg.get("mangaRoot"));
    let mut cat = String::new();
    if !root.is_empty() {
        let norm = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_lowercase();
        let (r, p) = (norm(&root), norm(path));
        if let Some(rest) = p.strip_prefix(&r) {
            let rest = rest.trim_start_matches('/');
            if let Some((first, tail)) = rest.split_once('/') {
                if !tail.is_empty() {
                    cat = first.to_string();
                }
            }
        }
    }
    if !cat.is_empty() {
        if let Some(Value::Object(rules)) = cfg.get("channelRules") {
            if let Some(Value::String(k)) = rules.get(&cat) {
                let k = k.trim();
                if !k.is_empty() && rows(cfg).iter().any(|r| s(r.get("key")) == k) {
                    return k.to_string();
                }
            }
        }
    }
    def
}

#[cfg(test)]
mod default_key_tests {
    use super::*;
    use serde_json::json;

    fn cfg(stores: Value, default_store: Option<&str>) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("stores".into(), stores);
        if let Some(k) = default_store {
            m.insert("defaultStore".into(), json!(k));
        }
        m
    }

    #[test]
    fn r2_preferred_when_default_store_missing() {
        let c = cfg(
            json!([
                {"key": "main", "provider": "telegram", "chatId": "1", "botToken": "t"},
                {"key": "b2", "provider": "s3", "bucket": "b"},
                {"key": "r2", "provider": "s3", "bucket": "r"}
            ]),
            None,
        );
        assert_eq!(default_key(&c), "r2");
        let c2 = cfg(
            json!([
                {"key": "main", "provider": "telegram", "chatId": "1", "botToken": "t"},
                {"key": "cloud", "provider": "s3", "bucket": "b"}
            ]),
            Some(""),
        );
        assert_eq!(default_key(&c2), "cloud");
    }

    #[test]
    fn explicit_telegram_default_is_respected() {
        let c = cfg(
            json!([
                {"key": "main", "provider": "telegram", "chatId": "1", "botToken": "t"},
                {"key": "r2", "provider": "s3", "bucket": "r"}
            ]),
            Some("main"),
        );
        assert_eq!(default_key(&c), "main");
    }

    #[test]
    fn only_telegram_falls_back_to_it() {
        let c = cfg(
            json!([{"key": "main", "provider": "telegram", "chatId": "1", "botToken": "t"}]),
            None,
        );
        assert_eq!(default_key(&c), "main");
    }
}

