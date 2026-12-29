//! 动画「在线看」—— 源注册表 + 本机 HLS 中继的共享层。
//!
//! # 链路
//!
//! girigiri /api.php/Vod/get_list → get_detail → get_play_info（MP4 直链）
//! akianime /bgmsearch/…?wd= → /bgmdetail/<sid>.html → /bgmplay/<sid>-<line>-<ep>
//! mxdm     /search/?wd= → /detail/<sid>/ → /play/<sid>-<line>-<ep>/
//! anime7   /vod-search/?wd= → /vod-detail/<sid>/ → /vod-play/<sid>-<line>-<ep>/
//! age      /search?query= → /detail/<sid> → /play/<sid>/<line>/<ep> → jx 页 Vurl
//!
//! 最后一跳交给 `onsrc_relay`：播放器只看到本机地址，Referer / 免校验 / 分段预取
//! 都在后端做，**任何播放器都不用配参数**。
//!
//! # 不做的事
//!
//! 不录播、不碰加密 VIP 线、不把源站内容写进动画库索引 —— 在线就是在线，
//! 下载仍走 qB。
//!
//! # 出网的两条硬约束
//!
//! 1. **必须像浏览器**：站方前面那层只认正常 UA（默认脚本 UA 直接 403）。
//! 2. **必须免校验证书**（只对这几个站）：站方证书链残缺，OpenSSL 一个字节都拿不到。
//!    取的只有公开页面和公开视频分段，请求头里没有 token / cookie。
//!    别把 `net_text()` 拿去请求任何需要登录的站。
//!
//! # 站方 WAF 很敏感（实测踩过）
//!
//! age 前面的 WAF 被连着打（比如"测 7 条线路"）会直接 RST **全部**请求，
//! 看起来像"站挂了 / 所有线路都不能用"。2026-11-15 实测：一口气十几次 detail 之后，
//! 连首页 40 秒都不回。所以出网全过闸门：**按域名**串行 + 最小间隔，不同域名各走各的
//! （视频 CDN 没这毛病，不能被站点的 0.7 秒拖住）。

use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;


use axum::body::Bytes;
use axum::extract::{Path as AxPath, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};

use crate::onsrc_relay as relay;
use crate::onsrc_sites as sites;
use crate::state::AppState;

pub(crate) use crate::onsrc_core::{
    any_source_enabled, base_of, pct, ranked_sites, source_enabled, source_error, source_of,
    source_quality,
};
pub(crate) use crate::onsrc_search::{search, search_one};
pub use crate::onsrc_player::{open_player, player_args, spawn_player};
pub(crate) use crate::onsrc_resolve::{detail, play, play_probe, probe, switch};
pub(crate) use crate::onsrc_http::{
    abs_url, host_of, lock, net_text, NetErr,
};

/// 后台把这一集的 m3u8 先解析好（不启播放器、不阻塞请求）。
///
/// ★ 预热只为了把 m3u8 灌进缓存，**不该占中继会话名额** —— 以前每预热一次就吃
/// 一个名额，反复开关面板 6 次就把**正在播的**会话挤掉，用户看到"播放链接过期"。
pub fn warm(state: Arc<AppState>, sid: String, line: String, ep: String, source: String) {
    tokio::spawn(async move {
        let _ = play(state, &sid, &line, &ep, &source, false).await;
    });
}

// ---------------------------------------------------------------- 路由

pub(crate) fn body_obj(body: &Bytes) -> Map<String, Value> {
    if body.is_empty() {
        return Map::new();
    }
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// 取一个字符串参数。
///
/// ⚠ **数字也要认**：前端把 `line` / `ep` 当 JSON 数字发（`{"line":1,"ep":1}`），
/// 只认 `as_str()` 会拿成空串，`is_digits` 立刻判"参数不对" —— 界面上就是
/// "这条线路测不通"，而后端其实一条请求都没发。现版用 `str(...)` 兜住了这件事。
pub(crate) fn s_of(b: &Map<String, Value>, k: &str) -> String {
    match b.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(v)) => v.to_string(),
        _ => String::new(),
    }
}
/// `GET /api/anime/onsrc/sources` —— 源描述的唯一来源（前端与隐藏页都读这里）。
pub async fn get_sources(State(state): State<Arc<AppState>>) -> Response {
    let cur = source_of(&state);
    let order_rows = ranked_sites(&state);
    let list: Vec<Value> = sites::SITES
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let order = order_rows.iter().position(|x| x.id == s.id).unwrap_or(i);
            json!({
                "id": s.id,
                "label": s.label,
                "icon": s.icon,
                "enabled": source_enabled(&state, s.id),
                "order": order,
                "tier": s.tier,
                "base": base_of(&state, s),
                "api": s.api_default,
                "quality": source_quality(&state, s),
            })
        })
        .collect();
    let ranked: Vec<&str> = order_rows.iter().map(|s| s.id).collect();
    axum::Json(json!({
        "ok": true, "default": sites::DEFAULT_SOURCE, "current": cur,
        "ranked": ranked, "sources": list,
    }))
    .into_response()
}

/// `POST /api/anime/onsrc/search {"q","source"}` —— 站内搜索（在线看的第一步）。
pub async fn post_search(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    axum::Json(search(state, &s_of(&b, "q"), 30, &s_of(&b, "source")).await).into_response()
}

/// `POST /api/anime/onsrc/detail {"sid","source"}` —— 线路 × 集数。
pub async fn post_detail(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    axum::Json(detail(state, &s_of(&b, "sid"), &s_of(&b, "source")).await).into_response()
}

fn stale_gen() -> Value {
    json!({"ok": false, "error": "stale_gen", "stale": true})
}

/// `/play` 的正式流程（`probeOnly=false`）：保持原响应语义；若等待期间代际已过期，
/// 回收刚建的 relay 会话并改回 `stale_gen`，防止旧慢请求泄漏会话/覆盖新请求。
async fn play_with_gen(state: Arc<AppState>, b: &Map<String, Value>, gen: u64) -> Value {
    let out = play(
        state,
        &s_of(b, "sid"),
        &s_of(b, "line"),
        &s_of(b, "ep"),
        &s_of(b, "source"),
        true,
    )
    .await;
    if out.get("ok").and_then(Value::as_bool) == Some(true)
        && !crate::onsrc_guard::is_play_gen_current(gen)
    {
        if let Some(token) = out.get("token").and_then(Value::as_str) {
            if let Some(sess) = relay::get_session(token) {
                relay::drop_session(&sess);
            }
        }
        return stale_gen();
    }
    out
}

/// `POST /api/anime/onsrc/play {"sid","line","ep","gen"?,"probeOnly"?}` —— 解析出 m3u8，
/// 起一个中继会话；`probeOnly=true` 只轻量解析探测（不建会话不预读）；`gen` 过期即作废。
pub async fn post_play(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let _busy = crate::onsrc_busy::Busy::begin();
    let b = body_obj(&body);
    let gen = b.get("gen").and_then(Value::as_u64).unwrap_or(0);
    if !crate::onsrc_guard::enter_play_gen(gen) {
        return axum::Json(stale_gen()).into_response();
    }
    let probe_only = b.get("probeOnly").and_then(Value::as_bool).unwrap_or(false);
    let out = if probe_only {
        play_probe(
            state,
            &s_of(&b, "sid"),
            &s_of(&b, "line"),
            &s_of(&b, "ep"),
            &s_of(&b, "source"),
        )
        .await
    } else {
        play_with_gen(state, &b, gen).await
    };
    axum::Json(out).into_response()
}

/// `POST /api/anime/onsrc/probe` —— 体检一条线路。
pub async fn post_probe(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    axum::Json(
        probe(
            state,
            &s_of(&b, "sid"),
            &s_of(&b, "line"),
            &s_of(&b, "ep"),
            &s_of(&b, "key"),
            &s_of(&b, "source"),
        )
        .await,
    )
    .into_response()
}




/// `POST /api/anime/onsrc/switch` —— 换条路接着播。
pub async fn post_switch(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let _busy = crate::onsrc_busy::Busy::begin();
    let b = body_obj(&body);
    let pos = b.get("pos").and_then(Value::as_f64);
    axum::Json(
        switch(
            state,
            &s_of(&b, "sid"),
            &s_of(&b, "ep"),
            &s_of(&b, "line"),
            &s_of(&b, "source"),
            pos,
        )
        .await,
    )
    .into_response()
}

/// `POST /api/anime/onsrc/open {"token","title"}` —— 把中继地址交给本机播放器。
pub async fn post_open(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let _busy = crate::onsrc_busy::Busy::begin();
    let b = body_obj(&body);
    let start = b.get("start").and_then(Value::as_f64).unwrap_or(0.0);
    let st = state.clone();
    let token = s_of(&b, "token");
    let title = s_of(&b, "title");
    // 会等两秒看播放器有没有立刻退出 —— 别占着 async 线程
    let out = tokio::task::spawn_blocking(move || open_player(st, &token, &title, start))
        .await
        .unwrap_or_else(|_| json!({"ok": false, "error": "播放器调用失败"}));
    axum::Json(out).into_response()
}

/// `POST /api/anime/onsrc/playing` —— 前端首帧回报。
///
/// 自动转源的闸门只认这个时间：起播期间（还没出画面）任何 error 都不换源。
/// 每集只需报一次；重复上报只会刷新稳定期起点。
pub async fn post_playing(State(state): State<Arc<AppState>>) -> Response {
    crate::onsrc_guard::note_playing(&state);
    axum::Json(json!({"ok": true})).into_response()
}

/// `POST /api/anime/onsrc/warm {"sid","line","ep"}` —— 后台先解析好，不阻塞请求。
pub async fn post_warm(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    warm(
        state,
        s_of(&b, "sid"),
        s_of(&b, "line"),
        s_of(&b, "ep"),
        s_of(&b, "source"),
    );
    axum::Json(json!({"ok": true, "queued": true})).into_response()
}

/// `GET /api/anime/onsrc/titles` —— 本地标题池（前端做拼音联想）。
pub async fn get_titles(State(st): State<Arc<AppState>>) -> Response {
    let mut pool = crate::onsrc_series::title_pool(&st.data_dir);
    /* 候选池的封面在这里顺手预热：下拉是本地即时出现的，图得先从磁盘直出。
       只预热 200px 那一档（下拉的 30×40 在 2x 屏也够），几百张约 8MB。 */
    let covers: Vec<String> = pool
        .get("items")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|it| it.get("cover").and_then(Value::as_str))
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();
    /* 已生成好的 60px 小图直接内联进响应：下拉渲染即成像，不发图片请求。
       没生成的不塞，前端回落到 /api/anime/pic（预热线程会慢慢补齐）。 */
    if let Some(items) = pool.get_mut("items").and_then(Value::as_array_mut) {
        /* 最多内联 600 张：一条 data URL 约 4KB，600 张 ≈ 2.4MB。
           再多的靠 /api/anime/pic 现取 —— 前端 localStorage 只有 5MB，
           池子几千条时不能把整份都塞进去。 */
        let mut inline = 0usize;
        for it in items.iter_mut() {
            if inline >= 600 {
                break;
            }
            let cover = it.get("cover").and_then(Value::as_str).unwrap_or("").to_string();
            if cover.is_empty() {
                continue;
            }
            if let Some(d) = st.covers.thumb_data_url(&st, &cover) {
                if let Some(o) = it.as_object_mut() {
                    o.insert("thumb".into(), json!(d));
                    inline += 1;
                }
            }
        }
    }
    st.covers.warm_pool(&st, covers);
    if let Some(o) = pool.as_object_mut() {
        o.insert("coverWarm".into(), st.covers.pool_warm_state());
    }
    axum::Json(pool).into_response()
}

/// `POST /api/anime/onsrc/suggest {"q"}` —— 搜索联想（Bangumi 候选条目）。
pub async fn post_suggest(body: Bytes) -> Response {
    let b = body_obj(&body);
    axum::Json(crate::onsrc_series::suggest(&s_of(&b, "q")).await).into_response()
}

/// `GET /api/anime/onsrc/hls/<token>/<name>` —— 中继入口。
pub async fn get_hls(
    State(st): State<Arc<AppState>>,
    AxPath((token, name)): AxPath<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Response {
    /* 直链（GiriGiri 的 MP4）：整文件透传，Range 原样转给上游 ——
       播放器靠 206 + Content-Range 拖动，缺了就只能从头播。 */
    if let Some((up, referer)) = relay::direct_of(&token, &name) {
        let range = headers
            .get(axum::http::header::RANGE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let proxy = mh_core::store::s(st.store.config().get("httpProxy"));
        return direct_file(&up, &referer, range, &proxy).await;
    }
    let (status, ctype, body) = relay::serve(&token, &name).await;
    (
        axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::OK),
        [(axum::http::header::CONTENT_TYPE, ctype)],
        body,
    )
        .into_response()
}

const ONSRC_PROXY_BYPASS: &str =
    "127.0.0.1,localhost,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16";

/// 直链透传专用客户端：与 `onsrc_http` 同一套代理路由（显式 httpProxy / 自动探测），
/// 代理串非法或建客户端失败时回退直连（与 `onsrc_http::request_clients` 同口径）。
async fn direct_client(configured: &str) -> reqwest::Client {
    let route = crate::cloud::proxy::resolve(configured).await;
    if route.proxy.is_empty() {
        return crate::onsrc_http::client().clone();
    }
    let Ok(pr) = reqwest::Proxy::all(&route.proxy) else {
        return crate::onsrc_http::client().clone();
    };
    reqwest::Client::builder()
        .user_agent(crate::onsrc_http::UA)
        .proxy(pr.no_proxy(reqwest::NoProxy::from_string(ONSRC_PROXY_BYPASS)))
        .connect_timeout(std::time::Duration::from_secs(12))
        .read_timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap_or_else(|_| crate::onsrc_http::client().clone())
}

/// 直链文件透传：状态码与 `Content-*` / `Accept-Ranges` 原样带回，正文边收边发。
///
/// ⚠ 这里**不能**加整请求超时：reqwest 的 `timeout` 覆盖正文，长片放到 60 秒
/// 就会被掐断。连不上由 client 的 `connect_timeout` 兜。
///
/// ★ 小 Range（mp4 尾部 `moov` 这类元数据）走 60 秒内存缓存：mpv 起播和每次 seek
/// 都要重新读它，命中即毫秒级返回，省掉 0.5~1.5 秒的上游往返。大 Range 流式块
/// 一个字节都不读进内存，照旧边收边发。
async fn direct_file(up: &str, referer: &str, range: Option<String>, proxy: &str) -> Response {
    let key = range.as_ref().map(|r| range_key(up, referer, r));
    if let Some(k) = &key {
        if let Some(hit) = lock(range_cache()).get(k, std::time::Instant::now()) {
            return range_out(hit.status, &hit.heads, axum::body::Body::from(hit.body));
        }
    }
    let cl = direct_client(proxy).await;
    let mut rb = cl.get(up).header("referer", referer);
    if let Some(r) = &range {
        rb = rb.header("range", r);
    }
    let resp = match rb.send().await {
        Ok(r) => r,
        Err(e) => {
            return (
                axum::http::StatusCode::BAD_GATEWAY,
                format!("取直链失败：{e}"),
            )
                .into_response()
        }
    };
    let status = resp.status();
    let heads: Vec<(axum::http::HeaderName, axum::http::HeaderValue)> = RANGE_HEADS
        .iter()
        .filter_map(|h| {
            resp.headers()
                .get(*h)
                .map(|v| (axum::http::HeaderName::from_static(h), v.clone()))
        })
        .collect();
    let len = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());
    if let (true, Some(k)) = (should_cache_range(status.as_u16(), len), key) {
        return match resp.bytes().await {
            Ok(b) => {
                lock(range_cache()).put(
                    k,
                    CachedRange {
                        status: status.as_u16(),
                        heads: heads.clone(),
                        body: b.clone(),
                        at: std::time::Instant::now(),
                    },
                );
                range_out(status.as_u16(), &heads, axum::body::Body::from(b))
            }
            Err(e) => (
                axum::http::StatusCode::BAD_GATEWAY,
                format!("取直链失败：{e}"),
            )
                .into_response(),
        };
    }
    range_out(
        status.as_u16(),
        &heads,
        axum::body::Body::from_stream(resp.bytes_stream()),
    )
}

/// 透传时原样带回的响应头（缓存命中时同样从缓存里还原这几条）。
const RANGE_HEADS: [&str; 6] = [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "last-modified",
    "etag",
];

/// 小 Range 缓存寿命：mp4 `moov` 这类元数据一分钟内不会变。
const RANGE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(60);
/// 最多 16 条（mpv 起播 + 几次 seek 够用）。
const RANGE_CACHE_ENTRIES: usize = 16;
/// 单条响应体上限 1.5MB：再大就是流式视频块了，不进内存。
const RANGE_CACHE_BODY_MAX: u64 = 1_500_000;
/// 总字节上限 16MB，压住整机内存。
const RANGE_CACHE_BYTES_MAX: usize = 16 * 1024 * 1024;

/// 缓存身份 = 上游地址 + Referer + `Range` 头：不同 Range 绝不会串数据。
pub(crate) fn range_key(up: &str, referer: &str, range: &str) -> String {
    format!("{up}|{referer}|{range}")
}

/// 只有「206 + 体积明确 ≤1.5MB」才值得缓存。
///
/// 200 全量、403 错误页、超大片、没给 Content-Length 的流式块一律 false ——
/// 缓存错响应比不缓存糟得多。
pub(crate) fn should_cache_range(status: u16, len: Option<u64>) -> bool {
    status == 206 && matches!(len, Some(n) if n > 0 && n <= RANGE_CACHE_BODY_MAX)
}

#[derive(Clone)]
pub(crate) struct CachedRange {
    pub(crate) status: u16,
    pub(crate) heads: Vec<(axum::http::HeaderName, axum::http::HeaderValue)>,
    pub(crate) body: Bytes,
    pub(crate) at: std::time::Instant,
}

/// 简易 LRU：按插入顺序排队，上限 16 条 / 16MB / 60 秒，超了从最旧的开始丢。
pub(crate) struct RangeCache {
    order: std::collections::VecDeque<(String, CachedRange)>,
    bytes: usize,
}

impl Default for RangeCache {
    fn default() -> Self {
        Self {
            order: std::collections::VecDeque::new(),
            bytes: 0,
        }
    }
}

impl RangeCache {
    /// 命中且未过期 → 取出并挪到队尾（最近使用）。
    pub(crate) fn get(&mut self, key: &str, now: std::time::Instant) -> Option<CachedRange> {
        self.prune(now);
        let pos = self.order.iter().position(|(k, _)| k == key)?;
        let item = self.order.remove(pos)?;
        let got = item.1.clone();
        self.order.push_back(item);
        Some(got)
    }

    pub(crate) fn put(&mut self, key: String, val: CachedRange) {
        if let Some(pos) = self.order.iter().position(|(k, _)| *k == key) {
            if let Some((_, old)) = self.order.remove(pos) {
                self.bytes = self.bytes.saturating_sub(old.body.len());
            }
        }
        self.bytes += val.body.len();
        self.order.push_back((key, val));
        while self.order.len() > RANGE_CACHE_ENTRIES || self.bytes > RANGE_CACHE_BYTES_MAX {
            let Some((_, old)) = self.order.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(old.body.len());
        }
    }

    /// 条数与占用字节（测试与容量核对用）。
    pub(crate) fn stats(&self) -> (usize, usize) {
        (self.order.len(), self.bytes)
    }

    /// TTL 是统一的，插入顺序即时间顺序：过期的一定排在最前面。
    fn prune(&mut self, now: std::time::Instant) {
        while let Some((_, v)) = self.order.front() {
            if now.saturating_duration_since(v.at) <= RANGE_CACHE_TTL {
                break;
            }
            let Some((_, old)) = self.order.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(old.body.len());
        }
    }
}

fn range_cache() -> &'static std::sync::Mutex<RangeCache> {
    static C: std::sync::OnceLock<std::sync::Mutex<RangeCache>> = std::sync::OnceLock::new();
    C.get_or_init(|| std::sync::Mutex::new(RangeCache::default()))
}

/// 按原状态码 + 原响应头把正文发回去（命中缓存与透传共用一套头）。
fn range_out(
    status: u16,
    heads: &[(axum::http::HeaderName, axum::http::HeaderValue)],
    body: axum::body::Body,
) -> Response {
    let mut out = Response::builder().status(status);
    for (k, v) in heads {
        out = out.header(k, v);
    }
    out.body(body).unwrap_or_else(|_| {
        (axum::http::StatusCode::BAD_GATEWAY, "直链回包没法转发").into_response()
    })
}


/// 由 `serve()` 在 bind 之后回填端口（中继地址要用）。
pub fn set_port(state: &AppState, port: u16) {
    state.port.store(port, Ordering::Relaxed);
}

/// 端口字段的初始化值（`AppState` 构造时用）。
pub fn new_port() -> AtomicU16 {
    AtomicU16::new(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onsrc_core::is_digits;
    use crate::onsrc_search::variants;
    use crate::onsrc_resolve::fmt_speed;

    #[test]
    fn variants_strip_subtitles_and_season() {
        assert_eq!(variants("无职转生")[0], "无职转生");
        let v = variants("无职转生 到了异世界就拿出真本事");
        assert_eq!(v[0], "无职转生 到了异世界就拿出真本事");
        // ★ 就是这条：站内搜索要逐字命中，"无职转生"有 5 条、全名一条都没有
        assert_eq!(v[1], "无职转生", "搜不到就退回前半段：{v:?}");
        let v = variants("葬送的芙莉莲 第二季");
        assert!(v.contains(&"葬送的芙莉莲".to_string()), "季数要剥掉：{v:?}");
        let v = variants("进击的巨人 最终季 完结篇");
        assert!(v.iter().any(|x| x.contains("进击的巨人")), "{v:?}");
        assert!(variants("").len() <= 1);
        assert!(variants("番").len() <= 3);
    }

    #[test]
    fn params_accept_json_numbers() {
        // ★ 前端把 line / ep 当 JSON **数字**发：{"line":1,"ep":1}。
        //   只认 as_str() 会拿成空串 → is_digits 判"参数不对" → 界面上显示
        //   "这条线路测不通"，而后端一条请求都没发。现版用 str(...) 兜住了。
        let doc: Map<String, Value> =
            serde_json::from_str(r#"{"sid":"2645","line":1,"ep":1,"key":"1","source":"anime7"}"#)
                .unwrap_or_default();
        assert_eq!(s_of(&doc, "line"), "1");
        assert_eq!(s_of(&doc, "ep"), "1");
        assert_eq!(s_of(&doc, "sid"), "2645");
        assert_eq!(s_of(&doc, "key"), "1");
        assert_eq!(s_of(&doc, "missing"), "");
    }

    #[test]
    fn digits_guard() {
        assert!(is_digits("20260029"));
        assert!(!is_digits(""));
        assert!(!is_digits("12a"));
        assert!(!is_digits("-1"));
    }

    #[test]
    fn abs_url_joins() {
        assert_eq!(
            abs_url("https://cdn/a/b/index.m3u8", "3000k/hls/mixed.m3u8"),
            "https://cdn/a/b/3000k/hls/mixed.m3u8"
        );
        assert_eq!(
            abs_url("https://cdn/a/index.m3u8", "/x/y.ts"),
            "https://cdn/x/y.ts"
        );
        assert_eq!(
            abs_url("https://cdn/a/index.m3u8", "https://other/z.ts"),
            "https://other/z.ts"
        );
    }

    #[test]
    fn host_extraction() {
        assert_eq!(host_of("https://share.dmhy.org/x"), "share.dmhy.org");
        assert_eq!(host_of("http://127.0.0.1:8997/api"), "127.0.0.1:8997");
    }

    #[test]
    fn net_error_wording() {
        // 站方限流要能让人看懂，不能甩英文原文
        assert!(NetErr::Busy {
            host: "x".into(),
            wait: 9
        }
        .why()
        .contains("限流"));
        assert!(NetErr::Http(403).why().contains("限流"));
        assert_eq!(NetErr::Http(404).why(), "站方回了 HTTP 404");
        assert!(NetErr::Reset("x".into()).why().contains("掐了连接"));
        assert!(NetErr::Timeout.why().contains("超时"));
        // 站级失败 vs 线路失败
        assert!(NetErr::Http(403).site_level());
        assert!(NetErr::Http(503).site_level());
        assert!(!NetErr::Http(404).site_level());
        assert!(!NetErr::Other("x".into()).site_level());
    }

    #[test]
    fn stale_gen_shape() {
        let v = stale_gen();
        assert_eq!(v["ok"], json!(false));
        assert_eq!(v["error"], json!("stale_gen"));
        assert_eq!(v["stale"], json!(true));
    }

    #[test]
    fn speed_format() {
        assert_eq!(fmt_speed(73), "73 KB/s");
        assert_eq!(fmt_speed(1024), "1.0 MB/s");
        assert_eq!(fmt_speed(419), "419 KB/s");
    }
}
