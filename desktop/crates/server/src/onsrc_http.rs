//! 在线源的出网层。
//!
//! 只做三件事：按域名排队、限流退避、把字节/文本/JSON 取回来。
//! 站点怎么解析在 `onsrc_sites`，中继在 `onsrc_relay`，这里不碰配置与业务。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use crate::onsrc_sites as sites;

pub(crate) const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                  (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 上游 URL + 相对地址 → 绝对地址（等价 `urljoin`）。
pub(crate) fn abs_url(base: &str, u: &str) -> String {
    let u = u.trim();
    if u.is_empty() {
        return base.to_string();
    }
    match reqwest::Url::parse(base).and_then(|b| b.join(u)) {
        Ok(v) => v.to_string(),
        Err(_) => u.to_string(),
    }
}

pub(crate) fn host_of(url: &str) -> String {
    let rest = match url.find("://") {
        Some(i) => &url[i + 3..],
        None => url,
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    rest[..end].to_ascii_lowercase()
}

/// 一次出网失败。
#[derive(Debug, Clone)]
pub enum NetErr {
    /// 站方在限流（刚被 RST 过）：这不是"这条线路坏了"，等一会儿再来。
    Busy {
        host: String,
        wait: u64,
    },
    Http(u16),
    /// 连接被掐（多半是 WAF）。
    Reset(String),
    Conn(String),
    Timeout,
    /// 解析出来的东西不对（不是网络问题）。
    Other(String),
}

impl NetErr {
    /// 异常 → 一句能给人看的原因（别把英文原文甩到界面上）。
    pub fn why(&self) -> String {
        match self {
            NetErr::Busy { wait, .. } => format!("站方正在限流，等十来秒再试（还要 {wait} 秒）"),
            NetErr::Http(403 | 429) => "站方限流（HTTP 403/429），等一会儿再试".into(),
            NetErr::Http(code) => format!("站方回了 HTTP {code}"),
            NetErr::Reset(_) => "站方掐了连接（多半在限流），等一会儿再试".into(),
            NetErr::Conn(e) => format!("连不上：{e}"),
            NetErr::Timeout => "超时".into(),
            NetErr::Other(e) => e.clone(),
        }
    }

    /// 这次失败是"站方不让"还是"这条线路不行"？前者不能算到线路成绩里。
    pub fn site_level(&self) -> bool {
        matches!(
            self,
            NetErr::Busy { .. } | NetErr::Http(403 | 429 | 503) | NetErr::Reset(_)
        )
    }
}

/// 严格校验 HTTPS 证书的直连客户端（NET-02：不再全局 danger_accept_invalid_certs）。
pub(crate) fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(12))
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            /* 逐次读超时：直链 MP4 走 `Body::from_stream` 时上游连上却不再吐字节，
               没有这一条会让 mpv 永久挂住。只掐「一个字节都没有」的静默读，
               不是整文件总时长，大文件慢放不受影响。 */
            .read_timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_default()
    })
}

const BYPASS_RANGES: &str =
    "127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16";

fn configured_proxy() -> &'static Mutex<String> {
    static P: OnceLock<Mutex<String>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(String::new()))
}

fn proxy_pool() -> &'static Mutex<HashMap<String, reqwest::Client>> {
    static POOL: OnceLock<Mutex<HashMap<String, reqwest::Client>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_proxy(p: &str) -> String {
    let p = p.trim();
    if p.is_empty() || p.contains("://") {
        p.to_string()
    } else {
        format!("http://{p}")
    }
}

/// httpProxy 变更时更新配置并清空代理 client 池（NET-01/05）。
pub(crate) fn set_http_proxy(proxy: &str) {
    *lock(configured_proxy()) = normalize_proxy(proxy);
    lock(proxy_pool()).clear();
}

fn client_for_proxy(proxy: &str) -> Result<reqwest::Client, String> {
    let p = normalize_proxy(proxy);
    if p.is_empty() {
        return Ok(client().clone());
    }
    {
        let m = lock(proxy_pool());
        if let Some(c) = m.get(&p) {
            return Ok(c.clone());
        }
    }
    let pr = reqwest::Proxy::all(&p)
        .map_err(|e| format!("代理地址不合法：{e}"))?
        .no_proxy(reqwest::NoProxy::from_string(BYPASS_RANGES));
    let c = reqwest::Client::builder()
        .user_agent(UA)
        .proxy(pr)
        .connect_timeout(Duration::from_secs(12))
        .pool_max_idle_per_host(16)
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_nodelay(true)
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP 客户端建不起来：{e}"))?;
    let mut m = lock(proxy_pool());
    if m.len() >= 16 {
        m.clear();
    }
    m.insert(p, c.clone());
    Ok(c)
}

async fn request_clients() -> (reqwest::Client, Option<reqwest::Client>) {
    let configured = lock(configured_proxy()).clone();
    let route = crate::cloud::proxy::resolve(&configured).await;
    if route.proxy.is_empty() {
        return (client().clone(), None);
    }
    match client_for_proxy(&route.proxy) {
        Ok(c) => (c, Some(client().clone())),
        Err(_) => (client().clone(), None),
    }
}

fn host_locks() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static M: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn gate_last() -> &'static Mutex<HashMap<String, Instant>> {
    static M: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn gate_ban() -> &'static Mutex<HashMap<String, Instant>> {
    static M: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn gap_of(host: &str) -> f64 {
    for s in sites::SITES {
        let site_host = host_of(s.base_default);
        if !site_host.is_empty() && (host == site_host || host.ends_with(&format!(".{site_host}")))
        {
            return s.gap;
        }
    }
    0.05
}

fn ban(host: &str, secs: u64) {
    lock(gate_ban()).insert(host.to_string(), Instant::now() + Duration::from_secs(secs));
}

async fn gate(host: &str, gap: f64) -> Result<(), NetErr> {
    let lk = {
        let mut g = lock(host_locks());
        g.entry(host.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    /* 队头阻塞保护：锁内要对同 host 的请求 `sleep` 让路（gap 最长数秒），
       播放器拉 m3u8/分片绝不能排在别人后面干等几十秒；3 秒拿不到锁就直接放行。 */
    let Ok(_guard) = tokio::time::timeout(Duration::from_secs(3), lk.lock()).await else {
        return Ok(());
    };
    if let Some(until) = lock(gate_ban()).get(host).copied() {
        let now = Instant::now();
        if until > now {
            return Err(NetErr::Busy {
                host: host.to_string(),
                wait: (until - now).as_secs() + 1,
            });
        }
    }
    let gap_d = Duration::from_secs_f64(gap.max(0.0));
    let last = lock(gate_last()).get(host).copied();
    if let Some(last) = last {
        let spent = last.elapsed();
        if spent < gap_d {
            tokio::time::sleep(gap_d - spent).await;
        }
    }
    lock(gate_last()).insert(host.to_string(), Instant::now());
    Ok(())
}

async fn net_get(url: &str, referer: Option<&str>, timeout: u64) -> Result<Vec<u8>, NetErr> {
    let host = host_of(url);
    let mut last = NetErr::Other("没发出请求".into());
    let (primary, fallback) = request_clients().await;
    for attempt in 0..2 {
        gate(&host, gap_of(&host)).await?;
        let cl = match (&fallback, attempt) {
            (Some(fb), 1) => fb,
            _ => &primary,
        };
        let mut rb = cl
            .get(url)
            .timeout(Duration::from_secs(timeout.max(5)));
        if let Some(r) = referer {
            rb = rb.header("referer", r);
        }
        match rb.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status >= 400 {
                    if status == 403 || status == 429 {
                        ban(&host, 15);
                    }
                    return Err(NetErr::Http(status));
                }
                /* 头已经回来了、读 body 时被掐：源站限流常见形态（"error decoding
                   response body"）。这和"连不上"不是一回事，换一条连接再试一次。 */
                match resp.bytes().await {
                    Ok(b) => return Ok(b.to_vec()),
                    Err(e) => {
                        last = NetErr::Conn(e.to_string());
                        if attempt == 0 {
                            tokio::time::sleep(Duration::from_millis(600)).await;
                            continue;
                        }
                        ban(&host, 8);
                    }
                }
            }
            Err(e) => {
                last = if e.is_timeout() {
                    NetErr::Timeout
                } else {
                    NetErr::Reset(e.to_string())
                };
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(1200)).await;
                    continue;
                }
                ban(&host, 8);
            }
        }
    }
    Err(last)
}

pub(crate) async fn net_text(
    url: &str,
    referer: Option<&str>,
    timeout: u64,
) -> Result<String, NetErr> {
    let body = net_get(url, referer, timeout).await?;
    Ok(String::from_utf8_lossy(&body).to_string())
}

/// 媒体分段专用通道：复用连接池 + tcp_nodelay，不走页面爬虫的全局主机锁和 8 秒连坐封禁；
/// 并发数已由 `onsrc_relay` 严格压在 ≤ 2 路。单段偶发抖动 250ms 内快速重试一次。
pub(crate) async fn net_segment(
    url: &str,
    referer: Option<&str>,
    timeout: u64,
) -> Result<Vec<u8>, NetErr> {
    let mut last = NetErr::Other("没发出请求".into());
    let (primary, fallback) = request_clients().await;
    for attempt in 0..2 {
        let cl = match (&fallback, attempt) {
            (Some(fb), 1) => fb,
            _ => &primary,
        };
        let mut rb = cl
            .get(url)
            .timeout(Duration::from_secs(timeout.max(30)));
        if let Some(r) = referer {
            rb = rb.header("referer", r);
        }
        match rb.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status >= 400 {
                    return Err(NetErr::Http(status));
                }
                match resp.bytes().await {
                    Ok(b) => return Ok(b.to_vec()),
                    Err(e) => {
                        last = NetErr::Conn(e.to_string());
                        if attempt == 0 {
                            tokio::time::sleep(Duration::from_millis(250)).await;
                            continue;
                        }
                    }
                }
            }
            Err(e) => {
                last = if e.is_timeout() {
                    NetErr::Timeout
                } else {
                    NetErr::Reset(e.to_string())
                };
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    continue;
                }
            }
        }
    }
    Err(last)
}

/// 源站图床专用：同一套浏览器 UA / 严格证书校验 / 走解析出的代理路由（可回退直连），但**不过站点闸门**。
///
/// 封面是几百张并发取的小图，走 `net_get` 的 50ms 闸门 + 403 封禁会把整批拖死；
/// 图床的 403 是按 URL 的，不该连坐整个 host。
pub(crate) async fn net_image(
    url: &str,
    referer: Option<&str>,
    timeout: u64,
) -> Result<Vec<u8>, String> {
    let (primary, fallback) = request_clients().await;
    let build = |cl: &reqwest::Client| {
        let mut rb = cl.get(url).timeout(Duration::from_secs(timeout.max(5)));
        if let Some(r) = referer {
            rb = rb.header("referer", r);
        }
        rb
    };
    let resp = match build(&primary).send().await {
        Ok(r) => r,
        Err(e) => match &fallback {
            Some(fb) => build(fb).send().await.map_err(|e| e.to_string())?,
            None => return Err(e.to_string()),
        },
    };
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| e.to_string())
}

