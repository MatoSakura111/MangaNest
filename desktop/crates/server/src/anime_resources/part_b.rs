use super::*;

/// URL 参数值用的编码：只动 `&` `%` 空格这类会破坏参数的字符，`:/ .` 保持原样。
///
/// `pct` 会把 `.` 也编成 `%2E` —— 放在 `dn` 里没问题，但 `tr=` 写成
/// `tracker%2Eopentrackr%2Eorg` 虽然合法，老客户端/日志里都难认。
pub(super) fn pct_url(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
    const URL_PARAM: &AsciiSet = &CONTROLS
        .add(b' ')
        .add(b'"')
        .add(b'<')
        .add(b'>')
        .add(b'`')
        .add(b'#')
        .add(b'?')
        .add(b'{')
        .add(b'}')
        .add(b'&')
        .add(b'%');
    utf8_percent_encode(s, URL_PARAM).to_string()
}

/// 判死要连续失败几次才成立（照 `netstate.DEAD_STREAK`：一次超时不算死）。
pub(super) const DEAD_STREAK: u32 = 2;

/// 判死后躲多久。比结果缓存（120 秒）短，免得一次网络抖动把源按死太久。
pub(super) const DEAD_TTL: Duration = Duration::from_secs(90);

/// 主机 → (连续连接失败次数, 判死时刻)。
pub(super) fn dead_map() -> &'static Mutex<HashMap<String, (u32, Option<Instant>)>> {
    static D: std::sync::OnceLock<Mutex<HashMap<String, (u32, Option<Instant>)>>> =
        std::sync::OnceLock::new();
    D.get_or_init(|| Mutex::new(HashMap::new()))
}

/// `https://host/path` → `host`（判死按域名，不按整条 URL）。
pub(super) fn host_of(url: &str) -> String {
    mh_core::paths::host_of(url).to_ascii_lowercase()
}

/// 这个域名是否已判死（90 秒内不再去撞墙）。
pub(super) fn host_is_dead(url: &str) -> bool {
    let h = host_of(url);
    let Ok(g) = dead_map().lock() else {
        return false;
    };
    match g.get(&h) {
        Some((_, Some(at))) => at.elapsed() < DEAD_TTL,
        _ => false,
    }
}

/// 记一次连接层失败；连续到 `DEAD_STREAK` 次就判死。
pub(super) fn note_connect_fail(url: &str) {
    let h = host_of(url);
    let Ok(mut g) = dead_map().lock() else { return };
    let e = g.entry(h).or_insert((0, None));
    e.0 += 1;
    if e.0 >= DEAD_STREAK {
        e.1 = Some(Instant::now());
    }
}

/// 通了就清零（否则一次抖动会累积到判死）。
pub(super) fn note_connect_ok(url: &str) {
    let h = host_of(url);
    let Ok(mut g) = dead_map().lock() else { return };
    g.remove(&h);
}

/// 一次 RSS 取回的结果。
pub(super) struct Fetch {
    pub(super) text: String,
    pub(super) err: String,
}

/// 自动代理探测只做一次，结果进 `proxy` 的缓存；资源搜索本身不 await 它。
pub(super) fn warm_auto_proxy() {
    if !PROXY_WARM.swap(true, Ordering::Relaxed) {
        tokio::spawn(async {
            let _ = crate::cloud::proxy::resolve("").await;
        });
    }
}

pub(super) async fn fetch_rss(
    state: &std::sync::Arc<crate::state::AppState>,
    url: &str,
    timeout: u64,
) -> Fetch {
    // ⚠ 别去撞墙：判死的域名直接返回，省掉 8~15 秒的空等。
    // 「我不用 vpn 才发现很多功能无法正常使用」——
    // 没 VPN 时 acgnx / dmhy / nyaa / comicat 整站被封（按 SNI 封，换 DNS 救不了）。
    if host_is_dead(url) {
        return Fetch {
            text: String::new(),
            err: format!("{} 当前网络连不上，本轮跳过", host_of(url)),
        };
    }
    let cfg = state.config();
    let configured = cfg
        .get("httpProxy")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    /* 首次资源搜索不走「先探 11 个本地代理再发请求」：那一步 PROBE_TIMEOUT=6s，
       会把 3s 预算整个吃掉。直连先拿 acgnx / comicat；探测放后台，下一次
       搜索命中缓存后再用代理。显式填了 httpProxy 的仍走原来的探测/回退。 */
    let tr: Arc<dyn crate::cloud::Transport> = if configured.is_empty() {
        match crate::cloud::proxy::cached(configured) {
            Some(route) => Arc::new(crate::cloud::ReqwestTransport::new(&route.proxy, timeout)),
            None => {
                warm_auto_proxy();
                Arc::new(crate::cloud::ReqwestTransport::new("", timeout))
            }
        }
    } else {
        state.cloud.transport(&cfg, timeout).await
    };
    let req = crate::cloud::HttpRequest {
        method: "GET".into(),
        url: url.to_string(),
        headers: vec![
            (
                "accept".into(),
                "application/rss+xml, application/xml, text/xml, */*".into(),
            ),
            ("user-agent".into(), UA.into()),
        ],
        body: Vec::new(),
    };
    match tr.send(req).await {
        Ok(r) if r.ok() => {
            note_connect_ok(url);
            let text = String::from_utf8_lossy(&r.body).to_string();
            Fetch {
                text,
                err: String::new(),
            }
        }
        Ok(r) => {
            // 站点回了 4xx/5xx：服务器活着，只是不给，不算连接层失败
            note_connect_ok(url);
            Fetch {
                text: String::new(),
                err: format!("HTTP {}", r.status),
            }
        }
        Err(e) => {
            note_connect_fail(url);
            Fetch {
                text: String::new(),
                err: e,
            }
        }
    }
}

pub(super) fn looks_like_rss(text: &str) -> bool {
    let head: String = text.chars().take(3000).collect();
    let low = head.to_lowercase();
    low.contains("<rss") || low.contains("<feed")
}

/// 一个资源条目的统一形状（前端按这些字段取）。
pub(super) fn item(
    src: &str,
    title: &str,
    torrent: &str,
    magnet: &str,
    page: &str,
    size: u64,
    published: &str,
    seeders: u64,
) -> Value {
    json!({
        "src": src,
        "title": title,
        "group": group_of(title),
        "torrent": torrent,
        "magnet": magnet,
        "page": page,
        "size": size,
        "pub": published,
        "seeders": seeders,
    })
}

pub(super) fn take16(s: &str) -> String {
    s.chars().take(16).collect()
}

pub(super) fn take10(s: &str) -> String {
    s.chars().take(10).collect()
}

pub(super) async fn search_acgnx(
    state: &std::sync::Arc<crate::state::AppState>,
    q: &str,
    limit: usize,
) -> (Vec<Value>, String) {
    let kw = pct(q);
    let mut last = String::new();
    for base in ["https://share.acgnx.cc", "https://share.acgnx.se"] {
        let url = format!("{base}/rss.xml?keyword={kw}");
        let f = fetch_rss(state, &url, 12).await;
        if !f.text.is_empty() && looks_like_rss(&f.text) {
            let mut out = Vec::new();
            for d in rss_items(&f.text) {
                let enc = str_of(&d, "@url");
                let title = str_of(&d, "title");
                let mut ih = btih_hex(&enc);
                if ih.is_empty() {
                    let h = hash_in_page(&str_of(&d, "guid"));
                    if !h.is_empty() {
                        ih = h;
                    }
                }
                let tor = if enc.ends_with(".torrent") || enc.contains(".torrent") {
                    enc.clone()
                } else {
                    String::new()
                };
                if tor.is_empty() && ih.is_empty() {
                    continue;
                }
                // 体积只在 description 的 `| 1.1GB |` 里（enclosure 的 length 恒 1）
                let size = size_in_desc(&str_of(&d, "description"));
                out.push(item(
                    "acgnx",
                    &title,
                    &tor,
                    &magnet_of(&ih, &title),
                    &first_nonempty(&[str_of(&d, "guid"), str_of(&d, "link")]),
                    size,
                    &take16(&str_of(&d, "pubDate")),
                    num_of(&d, "seeders"),
                ));
                if out.len() >= limit {
                    break;
                }
            }
            return (out, String::new());
        }
        last = if f.err.is_empty() {
            "返回的不是 RSS（站点可能挡了直连）".into()
        } else {
            f.err
        };
    }
    (Vec::new(), last)
}

pub(super) async fn search_comicat(
    state: &std::sync::Arc<crate::state::AppState>,
    q: &str,
    limit: usize,
) -> (Vec<Value>, String) {
    let kw = pct(q);
    let mut last = String::new();
    for base in ["http://2.comicat.122000.xyz", "https://www.comicat.org"] {
        let url = format!("{base}/rss-{kw}.xml");
        let f = fetch_rss(state, &url, 12).await;
        if !f.text.is_empty() && looks_like_rss(&f.text) {
            let mut out = Vec::new();
            for d in rss_items(&f.text) {
                let tor = str_of(&d, "@url");
                if !tor.contains("uploadbt") && !tor.ends_with(".torrent") {
                    continue;
                }
                let title = str_of(&d, "title");
                let mut ih = hash_in_query(&tor);
                if ih.is_empty() {
                    ih = hash_in_page(&str_of(&d, "guid"));
                }
                let page = first_nonempty(&[str_of(&d, "guid"), str_of(&d, "link")]);
                let group = {
                    let g = group_of(&title);
                    if g.is_empty() {
                        str_of(&d, "author")
                    } else {
                        g
                    }
                };
                let mut it = item(
                    "comicat",
                    &title,
                    &tor,
                    &magnet_of(&ih, &title),
                    &page,
                    size_bytes(&str_of(&d, "size")),
                    &take16(&str_of(&d, "pubDate")),
                    num_of(&d, "seeders"),
                );
                if let Some(o) = it.as_object_mut() {
                    o.insert("group".into(), json!(group));
                }
                out.push(it);
                if out.len() >= limit {
                    break;
                }
            }
            return (out, String::new());
        }
        last = if f.err.is_empty() {
            "连不上漫猫的 RSS".into()
        } else {
            f.err
        };
    }
    (Vec::new(), last)
}

pub(super) async fn search_dmhy(
    state: &std::sync::Arc<crate::state::AppState>,
    q: &str,
    limit: usize,
) -> (Vec<Value>, String) {
    let url = format!(
        "https://share.dmhy.org/topics/rss/rss.xml?keyword={}",
        pct(q)
    );
    let f = fetch_rss(state, &url, 15).await;
    if f.text.is_empty() || !looks_like_rss(&f.text) {
        return (
            Vec::new(),
            if f.err.is_empty() {
                "动漫花园没回 RSS".into()
            } else {
                f.err
            },
        );
    }
    let mut out = Vec::new();
    for d in rss_items(&f.text) {
        let mag = str_of(&d, "@url");
        if !mag.starts_with("magnet:") {
            continue;
        }
        let title = str_of(&d, "title");
        out.push(item(
            "dmhy",
            &title,
            "",
            // ⚠ dmhy 的 btih 是 base32，qB 只认 hex；这里就地换掉，trackers 全保留
            &magnet_hex_btih(&mag),
            &str_of(&d, "link"),
            size_bytes(&str_of(&d, "size")),
            &take16(&str_of(&d, "pubDate")),
            0,
        ));
        if out.len() >= limit {
            break;
        }
    }
    (out, String::new())
}

pub(super) async fn search_mikan(
    state: &std::sync::Arc<crate::state::AppState>,
    q: &str,
    limit: usize,
) -> (Vec<Value>, String) {
    let kw = pct(q);
    let mut last = String::new();
    // `mikanani.me` 直连超时，`mikanime.tv` 才通。全都不通时也要试第一条，
    // 这样拿到的错误是真的错误，而不是被静默吞掉。
    for base in ["https://mikanime.tv", "https://mikanani.me"] {
        let url = format!("{base}/RSS/Search?searchstr={kw}");
        let f = fetch_rss(state, &url, 12).await;
        if !f.text.is_empty() && looks_like_rss(&f.text) {
            let mut out = Vec::new();
            for d in rss_items(&f.text) {
                let tor = str_of(&d, "@url");
                if !tor.ends_with(".torrent") {
                    continue;
                }
                let title = str_of(&d, "title");
                // mikan 的种子文件名就是 infoHash
                let ih = tor
                    .rsplit('/')
                    .next()
                    .unwrap_or("")
                    .split('.')
                    .next()
                    .unwrap_or("")
                    .to_lowercase();
                out.push(item(
                    "mikan",
                    &title,
                    &tor,
                    &magnet_of(&ih, &title),
                    &str_of(&d, "link"),
                    str_of(&d, "@length").parse::<u64>().unwrap_or(0),
                    &take10(&str_of(&d, "pubDate")),
                    0,
                ));
                if out.len() >= limit {
                    break;
                }
            }
            return (out, String::new());
        }
        last = if f.err.is_empty() {
            "Mikan 没回内容".into()
        } else {
            f.err
        };
    }
    (Vec::new(), last)
}

pub(super) async fn search_nyaa(
    state: &std::sync::Arc<crate::state::AppState>,
    q: &str,
    limit: usize,
) -> (Vec<Value>, String) {
    let url = format!("https://nyaa.si/?page=rss&q={}&c=1_2&f=0", pct(q));
    let f = fetch_rss(state, &url, 8).await;
    if f.text.is_empty() || !looks_like_rss(&f.text) {
        return (
            Vec::new(),
            if f.err.is_empty() {
                "nyaa 没回 RSS".into()
            } else {
                f.err
            },
        );
    }
    let mut out = Vec::new();
    for d in rss_items(&f.text) {
        let tor = str_of(&d, "link");
        if !tor.ends_with(".torrent") {
            continue;
        }
        let title = str_of(&d, "title");
        let ih = str_of(&d, "infoHash");
        out.push(item(
            "nyaa",
            &title,
            &tor,
            &magnet_of(&ih, &title),
            &str_of(&d, "guid"),
            size_bytes(&str_of(&d, "size")),
            &take16(&str_of(&d, "pubDate")),
            num_of(&d, "seeders"),
        ));
        if out.len() >= limit {
            break;
        }
    }
    (out, String::new())
}

pub(super) fn str_of(d: &Map<String, Value>, k: &str) -> String {
    d.get(k)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

pub(super) fn num_of(d: &Map<String, Value>, k: &str) -> u64 {
    str_of(d, k).parse::<u64>().unwrap_or(0)
}

pub(super) fn first_nonempty(xs: &[String]) -> String {
    xs.iter()
        .find(|x| !x.is_empty())
        .cloned()
        .unwrap_or_default()
}

/// 从 `?hash=<40hex>` 取。
pub(super) fn hash_in_query(s: &str) -> String {
    let low = s.to_lowercase();
    let Some(i) = low.find("hash=") else {
        return String::new();
    };
    let rest = &s[i + 5..];
    let h: String = rest.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
    if h.len() == 40 {
        h.to_lowercase()
    } else {
        String::new()
    }
}

/// 从 `/show-<40hex>.html` 取。
pub(super) fn hash_in_page(s: &str) -> String {
    let low = s.to_lowercase();
    let Some(i) = low.find("/show-") else {
        return String::new();
    };
    let rest = &s[i + 6..];
    let h: String = rest.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
    if h.len() == 40 {
        h.to_lowercase()
    } else {
        String::new()
    }
}

/// description 里的 `| 1.1GB |`。
pub(super) fn size_in_desc(desc: &str) -> u64 {
    // 字面量正则不可能编译失败；真失败了就当没体积（返回 0），绝不 panic
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    let Some(re) = RE.get_or_init(|| regex::Regex::new(r"\|\s*([\d.]+\s*[KMGT]i?B)\s*\|").ok())
    else {
        return 0;
    };
    match re.captures(desc) {
        Some(c) => c.get(1).map(|m| size_bytes(m.as_str())).unwrap_or(0),
        None => 0,
    }
}

/// 给单个源套总预算：到点就放弃它，返回已经拿到的部分（目前是空）。
/// 不是把五个源串起来等，而是五个并发都受同一个 3 秒上限约束。
pub(super) async fn budgeted<F>(fut: F) -> (Vec<Value>, String, bool)
where
    F: std::future::Future<Output = (Vec<Value>, String)>,
{
    match tokio::time::timeout(RES_BUDGET, fut).await {
        Ok((rows, err)) => (rows, err, false),
        Err(_) => (
            Vec::new(),
            format!("超过 {} 秒预算，先跳过", RES_BUDGET.as_secs()),
            true,
        ),
    }
}

