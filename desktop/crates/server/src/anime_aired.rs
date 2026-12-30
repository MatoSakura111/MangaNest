//! 按 Bangumi 算「缺哪几集」+ 番名换站外详情页。
//!
//! 两条都不需要 BT 引擎，只要 Bangumi 一个 HTTP 源 —— 所以能真正做完。
//!
//! 三条口径（都是用户踩过之后定的，别改）：
//!
//! 1. **目录名带 `[bgm-554779]` 就直接直达那个条目**，不要按名字模糊搜。
//!    现版原话：「比按番名模糊搜准得多」。`命运石之门` 按名字搜的第 1 条
//!    是 IBM 那部 4 集短片（115660，7.0），正片 10380 是 8.8 —— 卡片上
//!    BGM 角标和封面就是这么错的。
//! 2. **`missing` 从 1 列到已放送集数**，不是"从本地最大集号往后"。
//!    本地有 1~3 集看着齐了，但 Bangumi 已放送 7 集 → 该说"缺 4 集"。
//! 两边口径必须一致（现版 修的）。
//! 3. **换不到详情页时如实回 `exact:false`**，让前端提示"只换到了搜索页"，
//!    不许当成功（「你提供的只是搜索页面搜到的而不是详情页」）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Map, Value};
use tokio::sync::OnceCell;

use crate::anime_discover::bgm_json_pub;
use crate::state::AppState;

fn s_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn q1(q: &std::collections::HashMap<String, String>, k: &str) -> String {
    q.get(k).cloned().unwrap_or_default()
}

pub(crate) fn today() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (y, mo, d) = civil(secs);
    format!("{y:04}-{mo:02}-{d:02}")
}

fn civil(secs: i64) -> (i64, u32, u32) {
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let dd = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, dd)
}

/// 从目录名里抠 `[bgm-554779]` 的条目号。
pub fn bgm_sid_of(dir: &str) -> Option<u64> {
    let lower = dir.to_lowercase();
    let i = lower.find("[bgm-")?;
    let rest = &dir[i + 5..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u64>().ok()
}

/// 已放送几集 / 共几集。
///
/// 只数 `airdate <= 今天` 的（还没播的不算"缺"）。
async fn aired_episodes(state: &Arc<AppState>, sid: u64) -> (u32, u32) {
    let url = format!("https://api.bgm.tv/v0/episodes?subject_id={sid}&type=0&limit=100&offset=0");
    let Ok(doc) = bgm_json_pub(state, &url, 10).await else {
        return (0, 0);
    };
    let arr = doc
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let t = today();
    let aired = arr
        .iter()
        .filter(|e| {
            let air = e
                .get("airdate")
                .and_then(Value::as_str)
                .unwrap_or("9999")
                .chars()
                .take(10)
                .collect::<String>();
            air <= t
        })
        .filter_map(|e| e.get("sort").and_then(Value::as_u64))
        .max()
        .unwrap_or(0) as u32;
    (aired, arr.len() as u32)
}

/// 在本周放送表里按番名找条目号（没有 `[bgm-xxx]` 标记时的退路）。
async fn sid_by_name(state: &Arc<AppState>, name: &str) -> Option<u64> {
    let season = crate::anime_discover::season_calendar_pub(state.clone()).await;
    let nm = mh_core::anime::clean_name(name);
    if nm.is_empty() {
        return None;
    }
    for d in season
        .get("days")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        for it in d
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            for k in ["name", "jp"] {
                let cand = it.get(k).and_then(Value::as_str).unwrap_or("");
                if cand.is_empty() {
                    continue;
                }
                let c = mh_core::anime::clean_name(cand);
                if !c.is_empty() && (c.contains(&nm) || nm.contains(&c)) {
                    if let Some(id) = it.get("id").and_then(Value::as_u64) {
                        return Some(id);
                    }
                }
            }
        }
    }
    None
}

// ---------------------------------------------------------------- aired：缓存 + 单飞 + stale 回退

/// 新鲜缓存有效期：30 分钟内直接回缓存副本。
const AIRED_TTL: Duration = Duration::from_secs(30 * 60);

/// 外网失败后的最短退避：这期间再请求直接回 stale，不反复撞外网。
const AIRED_STALE_RETRY: Duration = Duration::from_secs(60);

/// 缓存最多留几条（只有超出才按最旧插入时间淘汰）。
const AIRED_MAX: usize = 300;

/// aired 缓存项：成功值 + 产生时间 + 最近一次失败刷新时间。
struct AiredEntry {
    at: Instant,
    value: Value,
    failed_at: Option<Instant>,
}

/// 缓存 key =（目录名, 番名）都 trim 后取全量：目录里的 `[bgm-N]` 与番名共同决定条目，
/// **绝不能只按裸番名**，否则同番不同季／不同番会串缓存。
type AiredKey = (String, String);

fn aired_cache() -> &'static Mutex<HashMap<AiredKey, AiredEntry>> {
    static M: OnceLock<Mutex<HashMap<AiredKey, AiredEntry>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn aired_inflight() -> &'static Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>> {
    static M: OnceLock<Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

fn aired_fresh(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) -> Option<Value> {
    let g = cache.lock().ok()?;
    let e = g.get(key)?;
    if e.at.elapsed() < AIRED_TTL {
        Some(e.value.clone())
    } else {
        None
    }
}

fn aired_stale(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) -> Option<Value> {
    let g = cache.lock().ok()?;
    g.get(key).map(|e| e.value.clone())
}

fn aired_backoff_stale(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) -> Option<Value> {
    let g = cache.lock().ok()?;
    let e = g.get(key)?;
    match e.failed_at {
        Some(t) if t.elapsed() < AIRED_STALE_RETRY && e.at.elapsed() >= AIRED_TTL => {
            Some(e.value.clone())
        }
        _ => None,
    }
}

fn aired_store(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey, value: Value) {
    let Ok(mut g) = cache.lock() else { return };
    if !g.contains_key(key) && g.len() >= AIRED_MAX {
        if let Some(old) = g.iter().min_by_key(|(_, e)| e.at).map(|(k, _)| k.clone()) {
            g.remove(&old);
        }
    }
    g.insert(key.clone(), AiredEntry { at: Instant::now(), value, failed_at: None });
}

fn aired_note_fail(cache: &Mutex<HashMap<AiredKey, AiredEntry>>, key: &AiredKey) {
    let Ok(mut g) = cache.lock() else { return };
    if let Some(e) = g.get_mut(key) {
        e.failed_at = Some(Instant::now());
    }
}

/// 通用单飞（与 resources 侧同一思路，各自私有实现，避免跨模块改公共文件）。
///
/// 绝不持 `MutexGuard` 跨 `.await`：只在短作用域里取/插 `Arc<OnceCell>` 后立刻放锁。
pub(super) async fn once_shared<K, T, F, Fut>(
    map: &Mutex<HashMap<K, Arc<OnceCell<T>>>>,
    key: K,
    f: F,
) -> T
where
    K: std::hash::Hash + Eq + Clone,
    T: Clone,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = T>,
{
    let cell: Arc<OnceCell<T>> = {
        let mut g = map.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        g.entry(key.clone())
            .or_insert_with(|| Arc::new(OnceCell::new()))
            .clone()
    };
    let value = cell.get_or_init(f).await.clone();
    {
        let mut g = map.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if g.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, &cell)) {
            g.remove(&key);
        }
    }
    value
}

/// 带 TTL / 单飞 / stale 回退的解析核心。`fetch` 返回 `Ok(成功 doc)`（可缓存）
/// 或 `Err(失败 doc)`（不缓存，下次可重试）。失败且有旧值则回退旧值并记退避。
async fn resolve_cached<F, Fut>(
    cache: &Mutex<HashMap<AiredKey, AiredEntry>>,
    inflight: &Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>>,
    key: AiredKey,
    fetch: F,
) -> Value
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Value, Value>>,
{
    if let Some(v) = aired_fresh(cache, &key) {
        return v;
    }
    once_shared(inflight, key.clone(), || async move {
        if let Some(v) = aired_fresh(cache, &key) {
            return v;
        }
        if let Some(v) = aired_backoff_stale(cache, &key) {
            return v;
        }
        match fetch().await {
            Ok(val) => {
                aired_store(cache, &key, val.clone());
                val
            }
            Err(fail) => match aired_stale(cache, &key) {
                Some(stale) => {
                    aired_note_fail(cache, &key);
                    stale
                }
                None => fail,
            },
        }
    })
    .await
}

/// 外网抓取结果：成功值 / 没找到条目 / 条目在但取不到放送进度。
enum AiredFetch {
    Ok(Value),
    NoSid,
    NoAired(u64),
}

/// 真去打 Bangumi：先定条目号，再拉放送进度、算缺集。
async fn fetch_aired(state: &Arc<AppState>, name: &str, dir: &str) -> AiredFetch {
    let mut sid = bgm_sid_of(dir);
    if sid.is_none() {
        sid = sid_by_name(state, name).await;
    }
    let Some(sid) = sid else {
        return AiredFetch::NoSid;
    };
    let (aired, total) = aired_episodes(state, sid).await;
    if aired == 0 {
        return AiredFetch::NoAired(sid);
    }
    // 被「单纯删」掉的集不再冒出来（见 anime_online 的隐藏账本）
    let hidden = crate::anime_online::online_hidden(&state.data_dir, &sid.to_string(), name);
    let hidden_set: std::collections::HashSet<u64> = hidden.iter().copied().collect();
    let missing: Vec<u64> = (1..=aired as u64)
        .filter(|n| !hidden_set.contains(n))
        .collect();
    AiredFetch::Ok(json!({
        "ok": true,
        "id": sid,
        "aired": aired,
        "total": total,
        "url": format!("https://bgm.tv/subject/{sid}"),
        "missing": missing,
        "hidden": hidden,
    }))
}

/// `GET /api/anime/aired?q=<番名>&dir=<目录>`
pub async fn get_aired(
    State(st): State<Arc<AppState>>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let name = q1(&q, "q");
    let dir = q1(&q, "dir");
    let key: AiredKey = (dir.trim().to_string(), name.trim().to_string());
    let value = resolve_cached(aired_cache(), aired_inflight(), key, || async move {
        match fetch_aired(&st, &name, &dir).await {
            AiredFetch::Ok(v) => Ok(v),
            AiredFetch::NoSid => Err(json!({
                "ok": false,
                "error": "没找到 Bangumi 条目",
                "aired": 0,
                "missing": [],
            })),
            AiredFetch::NoAired(sid) => Err(json!({
                "ok": false,
                "error": "Bangumi 那边取不到放送进度",
                "id": sid,
                "aired": 0,
                "missing": [],
            })),
        }
    })
    .await;
    axum::Json(value).into_response()
}

// ---------------------------------------------------------------- 站外详情页

/// `POST /api/anime/site {"site","name"}` —— 番名换站外详情页。
///
/// 只有三家：Bangumi / IMDb / 萌娘百科（AniList、MAL 已删，前端也不给入口）。
/// 换不到详情页就回 `exact:false` + 搜索页地址 —— **不许当成功**。
pub async fn post_site(State(st): State<Arc<AppState>>, body: Bytes) -> Response {
    let b: Map<String, Value> = if body.is_empty() {
        Map::new()
    } else {
        serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    };
    let site = s_of(b.get("site")).to_lowercase();
    let name = s_of(b.get("name"));
    if name.is_empty() {
        return axum::Json(json!({"ok": false, "error": "没有番名"})).into_response();
    }
    let enc = pct(&name);
    match site.as_str() {
        "bangumi" => {
            // 先试本周表归一，拿不到就回搜索页
            if let Some(sid) = sid_by_name(&st, &name).await {
                return axum::Json(json!({
                    "ok": true,
                    "exact": true,
                    "url": format!("https://bgm.tv/subject/{sid}"),
                    "id": sid,
                }))
                .into_response();
            }
            axum::Json(json!({
                "ok": true,
                "exact": false,
                "url": format!("https://bgm.tv/subject_search/{enc}?cat=2"),
            }))
            .into_response()
        }
        "imdb" => {
            // IMDb 不给免 key 的搜索 API；按名字拼搜索页最稳，不编 id
            axum::Json(json!({
                "ok": true,
                "exact": false,
                "url": format!("https://www.imdb.com/find/?q={enc}&s=tt&ttype=tv"),
            }))
            .into_response()
        }
        "moegirl" => axum::Json(json!({
            "ok": true,
            "exact": false,
            "url": format!("https://zh.moegirl.org.cn/index.php?search={enc}"),
        }))
        .into_response(),
        other => axum::Json(json!({
            "ok": false,
            "error": format!("不认识的站点：{other}（只有 bangumi / imdb / moegirl）"),
        }))
        .into_response(),
    }
}

fn pct(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 目录名里的 `[bgm-N]` 要能抠出来（大小写不敏感）。
    #[test]
    fn bgm_sid_from_dir() {
        assert_eq!(bgm_sid_of("F:\\Anime\\某番 [bgm-554779]"), Some(554_779));
        assert_eq!(bgm_sid_of("D:\\x\\[BGM-123] y"), Some(123));
        assert_eq!(bgm_sid_of("F:\\Anime\\没有标记"), None);
        assert_eq!(bgm_sid_of(""), None);
        // 只有标记没有数字
        assert_eq!(bgm_sid_of("[bgm-]x"), None);
    }

    /// 日期换算：和 `date -u -d @1700000000` 对齐。
    #[test]
    fn civil_ok() {
        assert_eq!(civil(1_700_000_000), (2023, 11, 14));
        let t = today();
        assert_eq!(t.len(), 10, "{t}");
        assert_eq!(&t[4..5], "-");
    }

    /// URL 编码要能编码中文。
    #[test]
    fn pct_encodes_chinese() {
        let got = pct("命运石之门");
        assert!(!got.contains('命'), "{got}");
        assert!(got.starts_with("%"), "{got}");
    }
}

#[cfg(test)]
mod perf_aired_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn cache() -> Mutex<HashMap<AiredKey, AiredEntry>> {
        Mutex::new(HashMap::new())
    }
    fn inflight() -> Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>> {
        Mutex::new(HashMap::new())
    }
    fn key(name: &str) -> AiredKey {
        ("D:/某番".to_string(), name.to_string())
    }

    /// 新鲜缓存命中不触发 fetch（同一 key 第二次调用直接回缓存）。
    #[tokio::test]
    async fn fresh_cache_hit_skips_fetch() {
        let cache = cache();
        let inflight = inflight();
        let calls = Arc::new(AtomicUsize::new(0));
        let k = key("n");
        let c = calls.clone();
        let v1 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "v": 1}))
        })
        .await;
        let c = calls.clone();
        let v2 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "v": 2}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1, "TTL 内应命中缓存不再 fetch");
        assert_eq!(v1, v2);
    }

    /// 同番不同季（不同目录/番名）走各自 key，互不串缓存。
    #[tokio::test]
    async fn different_keys_are_isolated() {
        let cache = cache();
        let inflight = inflight();
        let calls = Arc::new(AtomicUsize::new(0));
        let ka: AiredKey = ("D:/某番 [bgm-1]".to_string(), "某番 第一季".to_string());
        let kb: AiredKey = ("D:/某番 [bgm-2]".to_string(), "某番 第二季".to_string());
        let c = calls.clone();
        let va = resolve_cached(&cache, &inflight, ka, || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "which": "a"}))
        })
        .await;
        let c = calls.clone();
        let vb = resolve_cached(&cache, &inflight, kb, || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "which": "b"}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2, "不同 key 各自 fetch");
        assert_eq!(va["which"], json!("a"));
        assert_eq!(vb["which"], json!("b"));
    }

    /// 缓存过期 + fetch 失败 → 回退旧值；且失败后进入 60s 退避，不再打外网。
    #[tokio::test]
    async fn expired_and_failure_falls_back_to_stale() {
        let cache = cache();
        let inflight = inflight();
        let k = key("n");
        {
            let mut g = cache.lock().unwrap();
            g.insert(
                k.clone(),
                AiredEntry {
                    at: Instant::now() - AIRED_TTL - Duration::from_secs(5),
                    value: json!({"ok": true, "old": true}),
                    failed_at: None,
                },
            );
        }
        let v = resolve_cached(&cache, &inflight, k.clone(), || async move {
            Err::<Value, Value>(json!({"ok": false, "error": "boom", "aired": 0, "missing": []}))
        })
        .await;
        assert_eq!(v["old"], json!(true), "过期且抓取失败要回退旧值");
        let calls = Arc::new(AtomicUsize::new(0));
        let c = calls.clone();
        let v2 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "new": true}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 0, "退避窗口内不应再 fetch");
        assert_eq!(v2["old"], json!(true));
    }

    /// 过期后 fetch 成功 → 刷新缓存，之后立即命中新值不再出网。
    #[tokio::test]
    async fn success_refreshes_cache() {
        let cache = cache();
        let inflight = inflight();
        let k = key("n");
        {
            let mut g = cache.lock().unwrap();
            g.insert(
                k.clone(),
                AiredEntry {
                    at: Instant::now() - AIRED_TTL - Duration::from_secs(5),
                    value: json!({"ok": true, "old": true}),
                    failed_at: None,
                },
            );
        }
        let v = resolve_cached(&cache, &inflight, k.clone(), || async move {
            Ok::<Value, Value>(json!({"ok": true, "new": true}))
        })
        .await;
        assert_eq!(v["new"], json!(true), "抓取成功应刷新缓存");
        let calls = Arc::new(AtomicUsize::new(0));
        let c = calls.clone();
        let v2 = resolve_cached(&cache, &inflight, k.clone(), || async move {
            c.fetch_add(1, Ordering::SeqCst);
            Ok::<Value, Value>(json!({"ok": true, "newer": true}))
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 0, "刷新后应立即命中缓存");
        assert_eq!(v2["new"], json!(true));
    }

    /// 并发同 key 只打一次 fetch（mock 计数闭包，不碰真实网络）。
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_singleflight_runs_fetch_once() {
        let cache: Arc<Mutex<HashMap<AiredKey, AiredEntry>>> = Arc::new(cache());
        let inflight: Arc<Mutex<HashMap<AiredKey, Arc<OnceCell<Value>>>>> = Arc::new(inflight());
        let calls = Arc::new(AtomicUsize::new(0));
        let k = key("n");
        let mut handles = Vec::new();
        for _ in 0..8 {
            let cache = cache.clone();
            let inflight = inflight.clone();
            let calls = calls.clone();
            let k = k.clone();
            handles.push(tokio::spawn(async move {
                resolve_cached(cache.as_ref(), inflight.as_ref(), k, || async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Ok::<Value, Value>(json!({"ok": true, "shared": true}))
                })
                .await
            }));
        }
        for h in handles {
            let v = h.await.unwrap();
            assert_eq!(v["shared"], json!(true));
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "并发同 key 只应 fetch 一次");
        assert!(inflight.lock().unwrap().is_empty(), "在途表应清空");
    }
}
