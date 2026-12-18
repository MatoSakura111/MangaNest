//! 出网代理：把 VPN 的本地端口**找出来**。
//!
//! 为什么必须有这一层（现版 `netproxy.py` 开头的现场记录）：
//! 这台机器直连不通。用户开着 VPN，代理在 `127.0.0.1:65532`，而 Windows
//! 注册表里登记的是另一个端口（实测 1339，死的）。于是：
//!
//! - 读系统代理 → 连 1339 → 超时
//! - 直连 → 也超时
//! - 结果所有「上传 / 建页 / 取图」全部失败，界面只写"连不上 Telegram"
//!
//! 顺序与现版一致：
//! 1. 设置页填的 `httpProxy`（用户显式指定，最高优先）
//! 2. 常见本地代理端口（并行探，最坏 6 秒）
//! 3. 直连
//!
//! 两个反直觉的点：
//! - **能直连 ≠ 该直连**。开着 VPN 时直连 Cloudflare 只要 0.5 秒，本地端口要 2 秒；
//!   "谁先通就用谁"会选中直连，然后 telegram / telegra.ph / workers.dev 全超时。
//!   所以代理永远先试完，一条都不通才考虑直连。
//! - **判"通"用 `status < 500`**：Cloudflare 无 token 回 400/404，那恰恰证明连上了。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 常见本地代理端口：Clash(7890/7897) / v2ray(10809/10808) / SS(1080) /
/// 各种加速器(65532/2080/8889) / 旧系统里残留的(1339)
const PORTS: &[u16] = &[
    65532, 7890, 7897, 10809, 1080, 10808, 8889, 2080, 1339, 33210, 8118,
];

/// 代理候选的探测目标：必须真的能到 Telegram，否则"通了"没有意义。
const PROBE_URL: &str = "https://api.telegram.org/";
/// 直连的探测目标：`api.telegram.org` 在国内 TCP 就被掐，拿它判直连永远是"不通"，
/// 而 Cloudflare 一路畅通 —— 2026-10-31 就是这个误判让界面写"都没通"。
const DIRECT_URL: &str = "https://api.cloudflare.com/client/v4/";
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);
/// 正常探测结论缓存时长：避免频繁探测，同时能在切换 FlClash/代理后很快感知。
const CACHE_TTL_OK: Duration = Duration::from_secs(45);
/// 全不通时的短缓存时长：用户刚打开代理时能在几秒内自动恢复。
const CACHE_TTL_FAIL: Duration = Duration::from_secs(12);

#[derive(Debug, Clone)]
pub struct Resolved {
    /// 空串 = 直连
    pub proxy: String,
    /// `设置页` / `自动探测 127.0.0.1:65532` / `直连` / `都没通`
    pub source: String,
}

#[derive(Debug, Clone)]
struct CacheEntry {
    resolved: Resolved,
    at: Instant,
}

impl CacheEntry {
    fn is_fresh(&self) -> bool {
        let ttl = if self.resolved.source.starts_with("都没通") {
            CACHE_TTL_FAIL
        } else {
            CACHE_TTL_OK
        };
        self.at.elapsed() < ttl
    }
}

fn cache() -> &'static Mutex<HashMap<String, CacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn probe_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 配置变了 / 连续失败时作废结论，下一次重新探。
pub fn invalidate() {
    cache().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// 本地代理端口连不上时作废缓存，触发下一次重新探测（例如刚关掉或切换了 FlClash）。
pub fn note_connect_error(proxy: &str) {
    if !proxy.trim().is_empty() {
        invalidate();
    }
}

/// 已经探过的结论（在 TTL 内）；没有或已过期返回 `None`。
pub fn cached(configured: &str) -> Option<Resolved> {
    let configured = normalize(configured);
    cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&configured)
        .filter(|e| e.is_fresh())
        .map(|e| e.resolved.clone())
}

/// 当前该走哪条路。`configured` 是设置页的 `httpProxy`（可空）。
pub async fn resolve(configured: &str) -> Resolved {
    let configured = normalize(configured);
    if let Some(hit) = cached(&configured) {
        return hit;
    }
    let _guard = probe_lock().lock().await;
    if let Some(hit) = cached(&configured) {
        return hit;
    }
    let got = probe_all(&configured).await;
    cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            configured,
            CacheEntry {
                resolved: got.clone(),
                at: Instant::now(),
            },
        );
    got
}

fn normalize(v: &str) -> String {
    let v = v.trim();
    if v.is_empty() {
        return String::new();
    }
    if v.contains("://") {
        v.to_string()
    } else {
        format!("http://{v}")
    }
}

async fn probe_all(configured: &str) -> Resolved {
    let mut cands: Vec<(String, String)> = Vec::new();
    if !configured.is_empty() {
        cands.push((configured.to_string(), "设置页".to_string()));
    }
    for p in PORTS {
        let url = format!("http://127.0.0.1:{p}");
        if url != configured {
            cands.push((url, format!("自动探测 127.0.0.1:{p}")));
        }
    }

    // 并行探，别串行：这台机器上连一个**没人听**的本地端口要 2.02 秒才回 10061
    // （不是立刻 RST），11 个串行就是 26 秒，全压在用户点开第一本书的那一下。
    let mut set = tokio::task::JoinSet::new();
    for (i, (proxy, source)) in cands.iter().cloned().enumerate() {
        set.spawn(async move {
            let ok = reachable(&proxy, PROBE_URL).await;
            (i, ok, proxy, source)
        });
    }
    let has_configured = !configured.is_empty();
    let mut configured_done = !has_configured;
    let mut best_auto: Option<(usize, String, String)> = None;
    while let Some(joined) = set.join_next().await {
        let Ok((i, ok, proxy, source)) = joined else { continue };
        if has_configured && i == 0 {
            if ok {
                set.abort_all();
                return Resolved { proxy, source };
            }
            configured_done = true;
            if let Some((_, p, s)) = best_auto {
                set.abort_all();
                return Resolved { proxy: p, source: s };
            }
            continue;
        }
        if ok {
            if configured_done {
                set.abort_all();
                return Resolved { proxy, source };
            }
            if best_auto.as_ref().is_none_or(|(bi, _, _)| i < *bi) {
                best_auto = Some((i, proxy, source));
            }
        }
    }
    if let Some((_, proxy, source)) = best_auto {
        return Resolved { proxy, source };
    }
    // 代理一条都不通，才考虑直连
    if reachable("", DIRECT_URL).await {
        return Resolved {
            proxy: String::new(),
            source: "直连".to_string(),
        };
    }
    Resolved {
        proxy: String::new(),
        source: "都没通（先按直连走）".to_string(),
    }
}

/// 这条路上能不能出网。
async fn reachable(proxy: &str, url: &str) -> bool {
    let mut b = reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .connect_timeout(PROBE_TIMEOUT);
    if proxy.is_empty() {
        // ⚠ 显式关掉系统代理：注册表里那个端口是死的，读它只会超时。
        b = b.no_proxy();
    } else {
        match reqwest::Proxy::all(proxy) {
            Ok(p) => b = b.proxy(p),
            Err(_) => return false,
        }
    }
    let client = match b.build() {
        Ok(c) => c,
        Err(_) => return false,
    };
    match client.get(url).send().await {
        Ok(r) => r.status().as_u16() < 500,
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_bare_host_port() {
        assert_eq!(normalize("127.0.0.1:65532"), "http://127.0.0.1:65532");
        assert_eq!(normalize(" http://127.0.0.1:7890 "), "http://127.0.0.1:7890");
        assert_eq!(normalize(""), "");
    }

    #[test]
    fn invalidate_clears_cache() {
        cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                "k".into(),
                CacheEntry {
                    resolved: Resolved {
                        proxy: "p".into(),
                        source: "s".into(),
                    },
                    at: Instant::now(),
                },
            );
        invalidate();
        assert!(cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty());
    }
}
