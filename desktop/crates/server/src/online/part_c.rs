use super::*;

/// 显式代理客户端一律绕过回环/私网/链路本地，自建源与局域网 WebDAV 不被送进远端代理。
const BYPASS_RANGES: &str = "127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16";

impl Online {
    /// 出网：先按项目那条路（代理），不通就**直连试一次**。
    ///
    /// 为什么两条路：漫画源站和 Telegram 不是同一批站点 —— 有的站在代理下超时、
    /// 直连反而通，有的反过来。拿 telegram 的探测结论去判源站必然误伤。
    ///
    /// 另外三件事是照官方客户端补的（缺一样就"官方能用、这里不能用"）：
    /// 1. 跟 30x（http 层不跟，302 的空 body 会被当成结果交回去）；
    /// 2. 存 Set-Cookie 并在后续带上（会话/分流都靠它）；
    /// 3. 按 Content-Encoding 解 gzip / deflate。
    pub async fn outbound(
        &self,
        cfg: &Map<String, Value>,
        method: &str,
        url: &str,
        headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        timeout: u64,
        src: &str,
    ) -> Result<Out, String> {
        let route = crate::cloud::proxy::resolve(&s_of(cfg.get("httpProxy"))).await;
        self.outbound_with_proxy(&route.proxy, method, url, headers, body, timeout, src)
            .await
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn outbound_with_proxy(
        &self,
        proxy: &str,
        method: &str,
        url: &str,
        headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        timeout: u64,
        src: &str,
    ) -> Result<Out, String> {
        self.outbound_with_proxy_limit(proxy, method, url, headers, body, timeout, src, MAX_BYTES)
            .await
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn outbound_with_proxy_limit(
        &self,
        proxy: &str,
        method: &str,
        url: &str,
        headers: Vec<(String, String)>,
        body: Option<Vec<u8>>,
        timeout: u64,
        src: &str,
        limit: usize,
    ) -> Result<Out, String> {
        let mut h: Vec<(String, String)> = headers
            .into_iter()
            .filter(|(k, _)| !k.eq_ignore_ascii_case("accept-encoding"))
            .collect();
        h.push(("Accept-Encoding".into(), "gzip, deflate".into()));

        let mut last_err = String::new();
        for attempt in 0..2 {
            match self
                .hops(proxy, method, url, &h, body.clone(), timeout, src, limit)
                .await
            {
                Ok(o) => {
                    if attempt == 0 && o.status >= 500 {
                        tokio::time::sleep(Duration::from_millis(600)).await;
                        continue;
                    }
                    return Ok(o);
                }
                Err(e) => {
                    if !proxy.is_empty() && e == "连不上" {
                        crate::cloud::proxy::note_connect_error(proxy);
                    }
                    last_err = e;
                    if attempt == 0 {
                        tokio::time::sleep(Duration::from_millis(600)).await;
                        continue;
                    }
                }
            }
        }
        if !proxy.is_empty() {
            if let Ok(o) = self
                .hops("", method, url, &h, body.clone(), timeout, src, limit)
                .await
            {
                return Ok(o);
            }
        }
        Err(if last_err.is_empty() {
            "请求失败".to_string()
        } else {
            last_err
        })
    }
    /// 探测专用：单次快速请求（代理不通时降级直连一次），不做 5xx 二次重试。
    pub(super) async fn outbound_once(
        &self,
        proxy: &str,
        method: &str,
        url: &str,
        headers: Vec<(String, String)>,
        timeout: u64,
        src: &str,
    ) -> Result<Out, String> {
        let mut h: Vec<(String, String)> = headers
            .into_iter()
            .filter(|(k, _)| !k.eq_ignore_ascii_case("accept-encoding"))
            .collect();
        h.push(("Accept-Encoding".into(), "gzip, deflate".into()));
        match self.hops(proxy, method, url, &h, None, timeout, src, MAX_BYTES).await {
            Ok(o) => Ok(o),
            Err(e) => {
                if !proxy.is_empty() {
                    if let Ok(o) = self.hops("", method, url, &h, None, timeout, src, MAX_BYTES).await {
                        return Ok(o);
                    }
                }
                Err(e)
            }
        }
    }
    /// 在线源出网地址安全校验统一入口（SEC-01/02）：先解析 DNS 对每个 IP 校验，
    /// 代理模式不跳过；仅已装源且 kv 显式配置的精确 host:port 可豁免私网（仍禁回环/链路本地/元数据）。
    pub(super) async fn url_allowed(&self, raw: &str, src: &str, _has_proxy: bool) -> bool {
        self.url_allowed_resolved(raw, src).await
    }
    pub(super) async fn url_allowed_resolved(&self, raw: &str, src: &str) -> bool {
        let Ok(u) = reqwest::Url::parse(raw.trim()) else {
            return false;
        };
        if !matches!(u.scheme(), "http" | "https") {
            return false;
        }
        let Some(host) = u.host_str() else {
            return false;
        };
        let port = u.port_or_known_default().unwrap_or(0);
        let bare = host
            .trim_matches(|c| c == '[' || c == ']')
            .trim_end_matches('.')
            .to_ascii_lowercase();
        if bare.is_empty() || blocked_name(&bare) {
            return false;
        }
        let selfhost = self.selfhost_origin_allowed(src, &bare, port);
        if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
            return if selfhost {
                selfhost_ip_ok(ip)
            } else {
                is_public_addr(ip)
            };
        }
        let Ok(addrs) = tokio::net::lookup_host((bare.as_str(), port)).await else {
            return false;
        };
        let mut ips: Vec<std::net::IpAddr> = addrs.map(|a| a.ip()).collect();
        if ips.is_empty() {
            return false;
        }
        ips.sort();
        ips.dedup();
        let key = format!(
            "{}|{}",
            if selfhost { "sh" } else { "pub" },
            ips.iter()
                .map(|ip| ip.to_string())
                .collect::<Vec<String>>()
                .join(",")
        );
        {
            let cache = self.host_ok.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((ok, at)) = cache.get(&key) {
                if at.elapsed() < Duration::from_secs(300) {
                    return *ok;
                }
            }
        }
        let ok = if selfhost {
            ips.iter().all(|ip| selfhost_ip_ok(*ip))
        } else {
            ips.iter().all(|ip| is_public_addr(*ip))
        };
        {
            let mut cache = self.host_ok.lock().unwrap_or_else(|e| e.into_inner());
            if cache.len() >= 512 {
                cache.clear();
            }
            cache.insert(key, (ok, Instant::now()));
        }
        ok
    }
    fn selfhost_origin_allowed(&self, src: &str, host: &str, port: u16) -> bool {
        if !matches!(src, "komga" | "kavita" | "lanraragi") {
            return false;
        }
        if self.read()["items"].get(src).is_none() {
            return false;
        }
        let kv = self.kv_all();
        let settings = kv
            .get(src)
            .and_then(Value::as_object)
            .and_then(|row| row.get("__settings"))
            .and_then(Value::as_object);
        let Some(settings) = settings else {
            return false;
        };
        ["base_url", "api", "server"].iter().any(|name| {
            settings
                .get(*name)
                .and_then(Value::as_str)
                .and_then(parse_config_origin)
                .map(|(h, p)| h == host && p == port)
                .unwrap_or(false)
        })
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn hops(
        &self,
        proxy: &str,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        timeout: u64,
        src: &str,
        limit: usize,
    ) -> Result<Out, String> {
        let client = self.client(proxy)?;
        let mut cur = fix_url(url);
        let mut method_now = method.to_string();
        let mut body_now = body;
        let mut via = if proxy.is_empty() { "direct" } else { "proxy" }.to_string();
        for hop in 0..=MAX_HOPS {
            // 重定向每一跳都重新校验目标 URL（防 302 跳内网/元数据地址）。
            if !self.url_allowed_resolved(&cur, src).await {
                return Err("目标地址不允许访问（非公网地址或被安全策略拦截）".to_string());
            }
            let mut hdrs = headers.to_vec();
            let ck = self.cookie_header(src, &cur);
            if !ck.is_empty() {
                if let Some(pos) = hdrs.iter().position(|(k, _)| k.eq_ignore_ascii_case("cookie")) {
                    let merged = merge_cookie_header(&ck, &hdrs[pos].1);
                    hdrs[pos].1 = merged;
                } else {
                    hdrs.push(("Cookie".into(), ck));
                }
            }
            let mut rb = client
                .request(
                    method_now
                        .parse::<reqwest::Method>()
                        .map_err(|e| format!("方法不合法：{e}"))?,
                    &cur,
                )
                .timeout(Duration::from_secs(timeout));
            for (k, v) in &hdrs {
                rb = rb.header(k.as_str(), v.as_str());
            }
            if let Some(b) = body_now.clone() {
                rb = rb.body(b);
            }
            let mut resp = rb.send().await.map_err(err_text)?;
            let status = resp.status().as_u16();
            let hdrs_out: Vec<(String, String)> = resp
                .headers()
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
                .collect();
            let mut raw: Vec<u8> = Vec::new();
            loop {
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        if raw.len().saturating_add(chunk.len()) > limit {
                            return Err("响应体超过大小上限".to_string());
                        }
                        raw.extend_from_slice(&chunk);
                    }
                    Ok(None) => break,
                    Err(e) => return Err(err_text(e)),
                }
            }
            self.save_cookies(src, &cur, &hdrs_out);
            let loc = hdrs_out
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("location"))
                .map(|(_, v)| v.clone())
                .unwrap_or_default();
            if matches!(status, 301 | 302 | 303 | 307 | 308) && !loc.is_empty() && hop < MAX_HOPS {
                cur = join_url(&cur, &loc);
                if matches!(status, 301 | 302 | 303) {
                    method_now = "GET".into();
                    body_now = None;
                }
                via = format!("{via}·{}跳", hop + 1);
                continue;
            }
            let body = decode_body(raw, &hdrs_out);
            return Ok(Out {
                status,
                headers: hdrs_out,
                body,
                via,
                final_url: cur,
            });
        }
        Err("跳转次数太多".to_string())
    }
    // ---- cookie 罐 ----
    pub(super) fn cookie_header(&self, src: &str, url: &str) -> String {
        let host = host_of(url).to_lowercase();
        if host.is_empty() {
            return String::new();
        }
        let jars = self.jars.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<String> = Vec::new();
        if let Some(jar) = jars.get(src) {
            for ((dom, name), val) in jar {
                if host == *dom || host.ends_with(&format!(".{dom}")) {
                    out.push(format!("{name}={val}"));
                }
            }
        }
        out.join("; ")
    }
    /// 解析并保存全部 Set-Cookie；尊重 Domain 属性与 Max-Age=0 / 空值删除。
    pub(super) fn save_cookies(&self, src: &str, url: &str, headers: &[(String, String)]) {
        let fallback_host = host_of(url).to_lowercase();
        if fallback_host.is_empty() {
            return;
        }
        let mut updates: Vec<(String, String, Option<String>)> = Vec::new();
        for (k, raw) in headers {
            if !k.eq_ignore_ascii_case("set-cookie") || raw.trim().is_empty() {
                continue;
            }
            let mut parts = raw.split(';');
            let first = parts.next().unwrap_or("").trim();
            let Some((name, val)) = first.split_once('=') else {
                continue;
            };
            let name = name.trim();
            let val = val.trim();
            if name.is_empty()
                || matches!(
                    name.to_lowercase().as_str(),
                    "path" | "expires" | "domain" | "max-age"
                )
            {
                continue;
            }
            let mut dom = fallback_host.clone();
            let mut remove = val.is_empty();
            for attr in parts {
                let attr = attr.trim();
                let Some((ak, av)) = attr.split_once('=') else {
                    continue;
                };
                match ak.trim().to_lowercase().as_str() {
                    "domain" => {
                        let d = av.trim().trim_start_matches('.').to_lowercase();
                        if !d.is_empty() {
                            dom = d;
                        }
                    }
                    "max-age" => {
                        if let Ok(secs) = av.trim().parse::<i64>() {
                            if secs <= 0 {
                                remove = true;
                            }
                        }
                    }
                    _ => {}
                }
            }
            updates.push((
                dom,
                name.to_string(),
                if remove { None } else { Some(val.to_string()) },
            ));
        }
        if updates.is_empty() {
            return;
        }
        let mut jars = self.jars.lock().unwrap_or_else(|e| e.into_inner());
        if !jars.contains_key(src) && jars.len() >= 64 {
            if let Some(oldest) = jars.keys().next().cloned() {
                jars.remove(&oldest);
            }
        }
        let jar = jars.entry(src.to_string()).or_default();
        for (dom, name, val) in updates {
            match val {
                Some(v) => {
                    jar.insert((dom, name), v);
                }
                None => {
                    jar.remove(&(dom, name));
                }
            }
        }
    }
    pub fn clear_cookies(&self, src: &str) {
        let key = src.trim();
        if key.is_empty() {
            return;
        }
        let mut jars = self.jars.lock().unwrap_or_else(|e| e.into_inner());
        jars.remove(key);
    }
    /// client 按规范化后的代理串缓存（上限 16），每次请求单独设置 timeout。redirect 自己跟，所以设 none。
    pub(super) fn client(&self, proxy: &str) -> Result<reqwest::Client, String> {
        let p = normalize_proxy_str(proxy);
        let key = p.clone();
        {
            let m = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(c) = m.get(&key) {
                return Ok(c.clone());
            }
        }
        let mut b = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .tcp_keepalive(Some(Duration::from_secs(30)))
            .pool_max_idle_per_host(16);
        if !p.is_empty() {
            let pr = reqwest::Proxy::all(&p)
                .map_err(|e| format!("代理地址不合法：{e}"))?
                .no_proxy(reqwest::NoProxy::from_string(BYPASS_RANGES));
            b = b.proxy(pr);
        }
        let c = b.build().map_err(|e| format!("HTTP 客户端建不起来：{e}"))?;
        {
            let mut m = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            if m.len() >= 16 {
                m.clear();
            }
            m.insert(key, c.clone());
        }
        Ok(c)
    }
    /// 清空代理客户端池与 DNS 判定缓存（配置 httpProxy 变更时调用）。
    pub fn clear_clients(&self) {
        self.clients.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.host_ok.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
    pub(super) async fn get_text(&self, cfg: &Map<String, Value>, url: &str) -> Result<String, String> {
        let h = vec![
            ("Accept".to_string(), "*/*".to_string()),
            ("User-Agent".to_string(), UA.to_string()),
        ];
        let out = self.outbound(cfg, "GET", url, h, None, 25, "").await?;
        if out.status >= 400 {
            return Err(format!("源站回了 HTTP {}", out.status));
        }
        Ok(String::from_utf8_lossy(&out.body[..out.body.len().min(MAX_BYTES)]).to_string())
    }
}

// ---------------------------------------------------------------- 纯函数
pub(super) struct Meta {
    pub(super) name: String,
    pub(super) key: String,
    pub(super) version: String,
    pub(super) cls: String,
}

/// 从脚本文本里抽元信息。**不执行** —— 只认字面量赋值。
///
/// ⚠ 不能只看文件前 4KB：源脚本常把一串辅助函数铺在 class 前面，
/// `hitomi` / `ikmmh` / `mycomic` / `goda` 的 `class X extends ComicSource`
/// 分别落在 23KB / 23KB / 5.5KB / 3.9KB。以前按"前 4KB 找 class"切，
/// 这四个源直接装不进来（报"可能不是漫画源"），而它们在种子包里是**内置**的。
///
/// 所以分两步：class 在全文中找；`name` / `key` / `version` 只从**类声明处往后**
/// 那一段里找。这样既不漏，也不会误抓前面的同名辅助函数/变量。
/// 字段正则锚在行首 —— 量出来的关键点，33 个内置源里每个字段都只匹配一次。
/// 字段名都在这个闭集里，正则常量手写而不是拼字符串 —— 拼字符串一旦拼错
/// 就是启动期 panic，而闸门不许非测试代码出现 `unwrap()`。
pub(super) const CLASS_RE: &str = r"class\s+(\w+)\s+extends\s+ComicSource";

pub(super) const NAME_RE: &str = r#"(?m)^\s*name\s*=\s*["']([^"']{1,120})["']"#;

pub(super) const KEY_RE: &str = r#"(?m)^\s*key\s*=\s*["']([^"']{1,120})["']"#;

pub(super) const VERSION_RE: &str = r#"(?m)^\s*version\s*=\s*["']([^"']{1,120})["']"#;

/// 编译失败时返回空串（调用方靠 `valid_key` / `cls.is_empty()` 报人话），不 panic。
pub(super) fn pick_in(text: &str, pattern: &str) -> String {
    regex::Regex::new(pattern)
        .ok()
        .and_then(|re| re.captures(text))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim().to_string())
        .unwrap_or_default()
}

pub(super) fn meta_of(js: &str) -> Meta {
    // 不执行 JS，但要认得 `class X extends ComicSource`
    let cls_re = match regex::Regex::new(CLASS_RE) {
        Ok(r) => r,
        Err(_) => {
            return Meta {
                name: String::new(),
                key: String::new(),
                version: String::new(),
                cls: String::new(),
            }
        }
    };
    let Some(m) = cls_re.captures(js) else {
        // 没有 class：报错时要说"没有 ComicSource"，而不是含糊的"找不到 key"。
        // 所以仍然把字段捞出来 —— 让 `install()` 的 key 检查通过、落到 cls 检查上，
        // 和现版 `online.py` 的报错顺序一致（先 key 后 cls）。
        let head: String = js.chars().take(4000).collect();
        return Meta {
            name: pick_in(&head, NAME_RE),
            key: pick_in(&head, KEY_RE),
            version: pick_in(&head, VERSION_RE),
            cls: String::new(),
        };
    };
    let cls = m.get(1).map(|x| x.as_str().to_string()).unwrap_or_default();
    // 类体开头这一段就够：字段声明永远在类的最前面
    let from = m.get(0).map(|x| x.start()).unwrap_or(0);
    let head: String = js[from..].chars().take(4000).collect();
    Meta {
        name: pick_in(&head, NAME_RE),
        key: pick_in(&head, KEY_RE),
        version: pick_in(&head, VERSION_RE),
        cls,
    }
}

pub(super) fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 64
        && key
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

/// `'' -> (1,0,6)`。源版本号都是三段式，够用；非数字当 0。
pub(super) fn ver_tuple(v: &str) -> Vec<u64> {
    v.split('.')
        .map(|p| {
            let digits: String = p.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse().unwrap_or(0)
        })
        .collect()
}

pub(super) fn is_http(url: &str) -> bool {
    let l = url.to_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

pub(super) fn has_hdr(h: &[(String, String)], name: &str) -> bool {
    h.iter().any(|(k, _)| k.eq_ignore_ascii_case(name))
}

pub(super) fn host_of(url: &str) -> String {
    if !url.contains("://") {
        return String::new();
    }
    mh_core::paths::host_of(url).to_string()
}

/// 源脚本拼 URL 时**不编码关键词**（`/search?q=one piece`），http 层会直接报
/// "URL can't contain control characters"。按 URI 保留字符表放行，其余编码。
/// 另外还原 `&amp;` —— 从 `<script>` 里的 JSON 拼出来的地址常带 HTML 实体。
pub(super) fn fix_url(url: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
    const UNSAFE: &AsciiSet = &CONTROLS
        .add(b' ')
        .add(b'"')
        .add(b'<')
        .add(b'>')
        .add(b'`')
        .add(b'{')
        .add(b'}')
        .add(b'|')
        .add(b'\\')
        .add(b'^');
    let u = url.replace("&amp;", "&");
    utf8_percent_encode(&u, UNSAFE).to_string()
}

pub(super) fn pct(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

pub(super) fn join_url(base: &str, loc: &str) -> String {
    if is_http(loc) {
        return loc.to_string();
    }
    if loc.starts_with("//") {
        let scheme = base.split("//").next().unwrap_or("https:");
        return format!("{scheme}{loc}");
    }
    let root = match base.find("://") {
        Some(i) => {
            let after = &base[i + 3..];
            match after.find('/') {
                Some(j) => &base[..i + 3 + j],
                None => base,
            }
        }
        None => base,
    };
    if loc.starts_with('/') {
        format!("{root}{loc}")
    } else {
        let dir = match base.rfind('/') {
            Some(i) if i > root.len() => &base[..i],
            _ => root,
        };
        format!("{dir}/{loc}")
    }
}

pub(super) fn sha1_hex(s: &str) -> String {
    let mut h = Sha1::new();
    h.update(s.as_bytes());
    format!("{:x}", h.finalize())
}

pub(super) fn img_key(url: &str, referer: &str, extra: &[(String, String)]) -> String {
    let mut sorted = extra.to_vec();
    sorted.sort();
    let sig = format!(
        "{url}|{referer}|{}",
        serde_json::to_string(&sorted).unwrap_or_default()
    );
    sha1_hex(&sig)
}

pub(crate) fn sniff_mime(raw: &[u8]) -> &'static str {
    if raw.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if raw.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if raw.starts_with(b"GIF8") {
        "image/gif"
    } else if raw.len() > 12 && &raw[0..4] == b"RIFF" && &raw[8..12] == b"WEBP" {
        "image/webp"
    } else if raw.len() >= 12
        && &raw[4..8] == b"ftyp"
        && matches!(&raw[8..12], b"avif" | b"avis" | b"mif1" | b"heic")
    {
        "image/avif"
    } else if raw.starts_with(b"BM") {
        "image/bmp"
    } else {
        "application/octet-stream"
    }
}

/// 过滤被 CDN 200 返回的 HTML/JSON 错误页，避免毒化本地图片缓存。
pub(crate) fn is_image_bytes(raw: &[u8]) -> bool {
    if raw.is_empty() {
        return false;
    }
    if sniff_mime(raw) != "application/octet-stream" {
        return true;
    }
    let trimmed = raw
        .iter()
        .skip_while(|b| b.is_ascii_whitespace())
        .take(16)
        .copied()
        .collect::<Vec<u8>>();
    if trimmed.is_empty() {
        return false;
    }
    let head = String::from_utf8_lossy(&trimmed).to_ascii_lowercase();
    !(head.starts_with("<!doctype")
        || head.starts_with("<html")
        || head.starts_with("<head")
        || head.starts_with("<?xml")
        || head.starts_with('{'))
}

pub(super) fn merge_cookie_header(jar_ck: &str, client_ck: &str) -> String {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, String> = HashMap::new();
    for src in [jar_ck, client_ck] {
        for part in src.split(';') {
            let p = part.trim();
            let Some((k, v)) = p.split_once('=') else {
                continue;
            };
            let k = k.trim();
            if k.is_empty() {
                continue;
            }
            if !map.contains_key(k) {
                order.push(k.to_string());
            }
            map.insert(k.to_string(), v.trim().to_string());
        }
    }
    order
        .into_iter()
        .filter_map(|k| map.get(&k).map(|v| format!("{k}={v}")))
        .collect::<Vec<String>>()
        .join("; ")
}

fn blocked_name(bare: &str) -> bool {
    matches!(
        bare,
        "localhost"
            | "metadata.google.internal"
            | "metadata.goog"
            | "169.254.169.254"
            | "100.100.100.200"
    ) || bare.ends_with(".localhost")
        || bare.ends_with(".local")
        || bare.ends_with(".internal")
}

fn parse_config_origin(raw: &str) -> Option<(String, u16)> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let u = reqwest::Url::parse(&with_scheme).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let host = u
        .host_str()?
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some((host, u.port_or_known_default().unwrap_or(0)))
}

fn normalize_proxy_str(proxy: &str) -> String {
    let p = proxy.trim();
    if p.is_empty() || p.contains("://") {
        p.to_string()
    } else {
        format!("http://{p}")
    }
}

fn is_cgnat(v4: std::net::Ipv4Addr) -> bool {
    let o = v4.octets();
    o[0] == 100 && (o[1] & 0xc0) == 64
}

fn is_public_addr(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.octets()[0] == 0
                || is_cgnat(v4))
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_addr(std::net::IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg0 & 0xfe00) == 0xfc00
                || (seg0 & 0xffc0) == 0xfe80)
        }
    }
}

/// 自建源豁免仍禁止回环、链路本地、元数据/CGNAT/未指定与组播；只放行局域网私网与公网。
fn selfhost_ip_ok(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            !(v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || v4.is_multicast()
                || v4.octets()[0] == 0
                || is_cgnat(v4))
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return selfhost_ip_ok(std::net::IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg0 & 0xffc0) == 0xfe80)
        }
    }
}

pub(super) fn decode_body(raw: Vec<u8>, headers: &[(String, String)]) -> Vec<u8> {
    let enc = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-encoding"))
        .map(|(_, v)| v.to_lowercase())
        .unwrap_or_default();
    if enc.contains("gzip") || raw.starts_with(&[0x1f, 0x8b]) {
        if let Some(out) = read_limited(flate2::read::GzDecoder::new(&raw[..])) {
            if !out.is_empty() {
                return out;
            }
        }
        if enc.contains("gzip") {
            return raw;
        }
    }
    if enc.contains("deflate") {
        if let Some(out) = read_limited(flate2::read::ZlibDecoder::new(&raw[..])) {
            if !out.is_empty() {
                return out;
            }
        }
        if let Some(out) = read_limited(flate2::read::DeflateDecoder::new(&raw[..])) {
            if !out.is_empty() {
                return out;
            }
        }
    }
    raw
}

fn read_limited<R: std::io::Read>(reader: R) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = reader.take(MAX_BYTES as u64 + 1);
    if limited.read_to_end(&mut out).is_err() {
        return None;
    }
    if out.len() > MAX_BYTES {
        out.truncate(MAX_BYTES);
    }
    Some(out)
}

/// 将源站拦截状态翻译为前端可分流的原因码（仅在拦截状态或明确 CF 挑战页时判为 cf，避免误伤 200 正文）。
pub(super) fn why(status: u16, text: &str) -> &'static str {
    let body = text.chars().take(4096).collect::<String>().to_lowercase();
    let cf_hard = body.contains("cf-browser-verification")
        || body.contains("/cdn-cgi/challenge-platform")
        || body.contains("<title>just a moment");
    let cf_soft = matches!(status, 403 | 503 | 429)
        && (body.contains("just a moment")
            || body.contains("attention required")
            || body.contains("challenge-platform")
            || body.contains("cloudflare"));
    if cf_hard || cf_soft {
        return "cf";
    }
    match status {
        401 | 407 => "login",
        403 => "deny",
        429 => "limit",
        s if s >= 500 => "server",
        0 => "net",
        _ => "",
    }
}

pub(super) fn err_text(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "超时".to_string()
    } else if e.is_connect() {
        "连不上".to_string()
    } else {
        e.without_url().to_string()
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn ip(s: &str) -> std::net::IpAddr {
        s.parse::<std::net::IpAddr>().expect("ip literal")
    }

    #[test]
    fn private_and_metadata_ranges_are_blocked() {
        for bad in [
            "127.0.0.1",
            "127.1.2.3",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.1.2.3",
            "::1",
            "fc00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_public_addr(ip(bad)), "{bad} 不应判定为公网");
        }
        for good in ["8.8.8.8", "1.1.1.1", "2606:4700::1"] {
            assert!(is_public_addr(ip(good)), "{good} 应判定为公网");
        }
        assert!(!selfhost_ip_ok(ip("127.0.0.1")));
        assert!(!selfhost_ip_ok(ip("169.254.1.1")));
        assert!(selfhost_ip_ok(ip("192.168.1.5")));
    }

    #[test]
    fn decode_body_truncates_decompression_bomb() {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let zeros = vec![0u8; MAX_BYTES + 1024 * 1024];
        enc.write_all(&zeros).expect("gzip 压缩");
        let packed = enc.finish().expect("gzip 收尾");
        assert!(packed.len() < 200_000);
        let h = vec![("Content-Encoding".to_string(), "gzip".to_string())];
        let out = decode_body(packed, &h);
        assert_eq!(out.len(), MAX_BYTES);
    }

    #[test]
    fn config_origin_and_proxy_normalization() {
        assert_eq!(
            parse_config_origin("http://192.168.1.5:25600/api"),
            Some(("192.168.1.5".to_string(), 25600))
        );
        assert_eq!(
            parse_config_origin("127.0.0.1:8080"),
            Some(("127.0.0.1".to_string(), 8080))
        );
        assert_eq!(parse_config_origin("ftp://x"), None);
        assert_eq!(normalize_proxy_str("127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(normalize_proxy_str("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
    }

    #[tokio::test]
    async fn url_allowed_requires_registered_selfhost_and_blocks_private() {
        let data = std::env::temp_dir().join(format!("mh_pkg16_sec_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data);
        let online = Online::with_home(&data, data.join("no-seed"), data.join("home"));
        assert_eq!(
            online.kv_set(
                "komga",
                &json!({"__settings": {"base_url": "http://192.168.1.5:25600"}})
            )["ok"],
            true
        );
        assert!(
            !online
                .url_allowed_resolved("http://192.168.1.5:25600/api", "komga")
                .await
        );
        online.write(&json!({"repos": [], "items": {"komga": {"builtin": true}}}));
        assert!(
            online
                .url_allowed_resolved("http://192.168.1.5:25600/api", "komga")
                .await
        );
        assert!(
            !online
                .url_allowed_resolved("http://192.168.1.5:9999/api", "komga")
                .await
        );
        assert!(
            !online
                .url_allowed_resolved("http://192.168.1.5:25600/api", "copy_manga")
                .await
        );
        assert!(
            !online
                .url_allowed_resolved("http://127.0.0.1:25600/api", "komga")
                .await
        );
        assert!(
            !online
                .url_allowed_resolved("http://169.254.169.254/latest", "komga")
                .await
        );
        assert!(
            !online
                .url_allowed_resolved("http://10.0.0.1/x", "copy_manga")
                .await
        );
        assert!(
            online
                .url_allowed_resolved("https://8.8.8.8/x", "copy_manga")
                .await
        );
        let _ = std::fs::remove_dir_all(&data);
    }
}
