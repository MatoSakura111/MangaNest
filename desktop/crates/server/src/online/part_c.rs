use super::*;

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
        // ★ 强制收敛 Accept-Encoding：源脚本常写 `gzip, deflate, br, zstd`，
        // 服务端（尤其 CF）就会真的回 br/zstd。没有那两个依赖时只能把压缩字节
        // 原样交回去，上层 JSON/HTML 解析当场崩 —— 表现就是"这个源随机抽风"。
        let mut h: Vec<(String, String)> = headers
            .into_iter()
            .filter(|(k, _)| !k.eq_ignore_ascii_case("accept-encoding"))
            .collect();
        h.push(("Accept-Encoding".into(), "gzip, deflate".into()));

        let route = crate::cloud::proxy::resolve(&s_of(cfg.get("httpProxy"))).await;
        let proxy = route.proxy.clone();

        let mut last_err = String::new();
        // 抽风重试：只重试一次，而且只认「连接层失败」和 5xx —— 403/404/429
        // 重试没有意义，反而给源站添堵。
        for attempt in 0..2 {
            match self
                .hops(&proxy, method, url, &h, body.clone(), timeout, src)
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
                    last_err = e;
                    if attempt == 0 {
                        tokio::time::sleep(Duration::from_millis(600)).await;
                        continue;
                    }
                }
            }
        }
        // 代理不通就直连一次（反过来不试：代理是用户配的，优先尊重）
        if !proxy.is_empty() {
            if let Ok(o) = self
                .hops("", method, url, &h, body.clone(), timeout, src)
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
    ) -> Result<Out, String> {
        let client = self.client(proxy)?;
        let mut cur = fix_url(url);
        let mut method_now = method.to_string();
        let mut body_now = body;
        let mut via = if proxy.is_empty() { "direct" } else { "proxy" }.to_string();
        for hop in 0..=MAX_HOPS {
            let mut hdrs = headers.to_vec();
            let ck = self.cookie_header(src, &cur);
            if !ck.is_empty() && !has_hdr(&hdrs, "cookie") {
                hdrs.push(("Cookie".into(), ck));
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
            let resp = rb.send().await.map_err(err_text)?;
            let status = resp.status().as_u16();
            let hdrs_out: Vec<(String, String)> = resp
                .headers()
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
                .collect();
            let raw = resp.bytes().await.map_err(err_text)?.to_vec();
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
    /// 只认一条 Set-Cookie。绝大多数站一次只设一个，够用。
    pub(super) fn save_cookies(&self, src: &str, url: &str, headers: &[(String, String)]) {
        let raw = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        if raw.is_empty() {
            return;
        }
        let first = raw.split(';').next().unwrap_or("").trim();
        let Some((name, val)) = first.split_once('=') else {
            return;
        };
        let name = name.trim();
        let val = val.trim();
        if name.is_empty()
            || matches!(
                name.to_lowercase().as_str(),
                "path" | "expires" | "domain" | "max-age"
            )
        {
            return;
        }
        let host = host_of(url).to_lowercase();
        if host.is_empty() {
            return;
        }
        let mut jars = self.jars.lock().unwrap_or_else(|e| e.into_inner());
        if !jars.contains_key(src) && jars.len() >= 64 {
            if let Some(oldest) = jars.keys().next().cloned() {
                jars.remove(&oldest);
            }
        }
        jars.entry(src.to_string())
            .or_default()
            .insert((host, name.to_string()), val.to_string());
    }
    /// client 仅按代理缓存，每次请求单独设置 timeout。redirect 自己跟，所以设 none。
    pub(super) fn client(&self, proxy: &str) -> Result<reqwest::Client, String> {
        let key = proxy.to_string();
        {
            let m = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(c) = m.get(&key) {
                return Ok(c.clone());
            }
        }
        let mut b = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(8);
        if !proxy.is_empty() {
            let p = reqwest::Proxy::all(proxy).map_err(|e| format!("代理地址不合法：{e}"))?;
            b = b.proxy(p);
        } else {
            b = b.no_proxy();
        }
        let c = b.build().map_err(|e| format!("HTTP 客户端建不起来：{e}"))?;
        self.clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, c.clone());
        Ok(c)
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

pub(super) fn sniff_mime(raw: &[u8]) -> &'static str {
    if raw.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if raw.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if raw.starts_with(b"GIF8") {
        "image/gif"
    } else if raw.len() > 12 && &raw[0..4] == b"RIFF" && &raw[8..12] == b"WEBP" {
        "image/webp"
    } else if raw.starts_with(b"BM") {
        "image/bmp"
    } else {
        "application/octet-stream"
    }
}

pub(super) fn decode_body(raw: Vec<u8>, headers: &[(String, String)]) -> Vec<u8> {
    let enc = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-encoding"))
        .map(|(_, v)| v.to_lowercase())
        .unwrap_or_default();
    if enc.contains("gzip") {
        let mut out = Vec::new();
        match flate2::read::GzDecoder::new(&raw[..]).read_to_end(&mut out) {
            Ok(_) => return out,
            Err(_) => return raw,
        }
    }
    if enc.contains("deflate") {
        let mut out = Vec::new();
        if flate2::read::ZlibDecoder::new(&raw[..])
            .read_to_end(&mut out)
            .is_ok()
        {
            return out;
        }
        // 有些站回的是裸 deflate（没有 zlib 头）
        let mut out2 = Vec::new();
        if flate2::read::DeflateDecoder::new(&raw[..])
            .read_to_end(&mut out2)
            .is_ok()
        {
            return out2;
        }
    }
    raw
}

/// 把"源站到底为什么不给"翻译成一句能显示的话。
/// 33 个源里一半在这台机器上用不了，答案通常就这几类，混在一起看不出来。
pub(super) fn why(status: u16, text: &str) -> &'static str {
    let body = text.to_lowercase();
    if body.contains("just a moment")
        || body.contains("cf-browser-verification")
        || body.contains("attention required")
        || body.contains("challenge-platform")
    {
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

