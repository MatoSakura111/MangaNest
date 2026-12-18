//! 在线源的搜索：名字变体、单源搜索、多源合并。
//!
//! 只负责"把番名搜成条目"，不碰详情、线路、播放器。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::time::{sleep, Instant};

use crate::onsrc_core::{
    any_source_enabled, bad_source, base_of, pick_site, pct, source_enabled, source_of,
    MAP_TTL_NAME, TTL_SEARCH,
};
use crate::onsrc_http::{lock, net_text, NetErr};
use crate::onsrc_sites::{self as sites, SearchItem, Site};
use crate::onsrc_store::{cache_get, cache_put, map_hit, map_set, now_secs};
use crate::state::AppState;

pub(crate) fn name_key(q: &str) -> String {
    q.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

static RX_VAR: Mutex<Option<Vec<regex::Regex>>> = Mutex::new(None);

pub fn variants(q: &str) -> Vec<String> {
    const PATS: &[&str] = &[
        r"[～~〜][^～~〜]*[～~〜]",
        r"第[0-9一二三四五六七八九十]+[季期部作]",
        /* 片名末尾的裸数字（「边缘行者 2」）：只当**搜索变体**，多给源站一次
        用裸名找第二季的机会；是否真的这一季仍由 item_score 的季度判定拦。 */
        r"\s+[1-9]\s*$",
        r"(剧场版|劇場版|完结篇|完結篇|最终季|OVA|OAD|TV版|动画版)",
        r"[（(][^）)]*[）)]",
    ];
    let mut g = lock(&RX_VAR);
    let res = g.get_or_insert_with(|| {
        PATS.iter()
            .filter_map(|p| regex::Regex::new(p).ok())
            .collect()
    });
    let mut s = q.to_string();
    for re in res.iter() {
        s = re.replace_all(&s, " ").to_string();
    }
    s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let s = s
        .trim_matches(|c: char| " -·:：～~".contains(c))
        .to_string();

    let mut out = vec![q.to_string()];
    if !s.is_empty() && s != q {
        out.push(s.clone());
    }
    let head = s
        .split(|c: char| " 　/·:：".contains(c))
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if head.chars().count() >= 2 && !out.contains(&head) {
        out.push(head);
    }
    out.truncate(3);
    out
}

async fn site_search(site: &Site, base: &str, q: &str) -> Result<Vec<SearchItem>, NetErr> {
    let mut items = match site.id {
        "girigiri" => {
            let api = if site.api_default.is_empty() {
                base
            } else {
                site.api_default
            };
            let url = format!(
                "{api}/api.php/Vod/get_list?offset=0&limit=24&vod_name={}",
                pct(q)
            );
            let text = net_text(&url, Some(&format!("{base}/")), 15).await?;
            let doc = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
            sites::gg_parse_search(&doc)
        }
        "akianime" => {
            let url = format!("{base}/bgmsearch/-------------.html?wd={}", pct(q));
            let html = net_text(&url, Some(&format!("{base}/")), 15).await?;
            sites::aki_parse_search(&html, base)
        }
        "mxdm" => {
            let url = format!("{base}/search/?wd={}", pct(q));
            let html = net_text(&url, Some(&format!("{base}/")), 15).await?;
            sites::mx_parse_search(&html)
        }
        "anime7" => {
            let url = format!("{base}/vod-search/?wd={}", pct(q));
            let html = net_text(&url, Some(&format!("{base}/")), 18).await?;
            sites::a7_parse_search(&html)
        }
        _ => {
            let url = format!("{base}/search?query={}", pct(q));
            let html = net_text(&url, None, 15).await?;
            sites::age_parse_search(&html)
        }
    };
    for it in &mut items {
        it.cover = sites::normalize_cover(site, base, &it.cover);
    }
    Ok(items)
}

/// 变体之间的呼吸间隔：源站 WAF 对同 IP 连击会整体 RST，三个变体不能一起打出去。
const HEDGE_GAP: Duration = Duration::from_millis(800);

/// 同一部番的多个叫法（原名 → 去后缀 → 主名）：第 1 个先发，800ms 没回来才补
/// 第 2 个（对冲），再 800ms 补第 3 个；谁先返回非空就用谁。
/// 输掉的那个结果直接丢弃 —— `net_text` 没有取消原语，让它自己跑完即可；
/// 缓存按**原名**写，后到的那份不会写坏别人。
async fn search_variants(site: &Site, base: &str, q: &str) -> Result<Vec<SearchItem>, NetErr> {
    let cands = variants(q);
    let Some(first) = cands.first() else {
        return Ok(Vec::new());
    };
    let rest: Vec<String> = cands.iter().skip(1).cloned().collect();
    let a = site_search(site, base, first);
    /* 第 2 / 3 个变体：每 800ms 补一个，空结果就接着等下一个。
       这里**不产生错误** —— 只有第 1 个变体失败才代表"这个源没连上"。 */
    let b = async {
        for c in rest.iter() {
            sleep(HEDGE_GAP).await;
            if let Ok(items) = site_search(site, base, c).await {
                if !items.is_empty() {
                    return items;
                }
            }
        }
        Vec::new()
    };
    tokio::pin!(a, b);
    tokio::select! {
        ra = a.as_mut() => {
            /* 第 1 个变体连不上就按原样报错：换词救不了断网，
               别把「没连上」从 0.1 秒拖到一两秒。 */
            if ra.is_err() { return ra; }
            if matches!(&ra, Ok(v) if !v.is_empty()) { return ra; }
            let rb = b.as_mut().await;
            if !rb.is_empty() { return Ok(rb); }
            ra
        }
        rb = b.as_mut() => {
            if !rb.is_empty() { return Ok(rb); }
            let ra = a.as_mut().await;
            if matches!(&ra, Ok(v) if !v.is_empty()) { return ra; }
            ra
        }
    }
}

pub(crate) async fn search_one(state: &AppState, site: &Site, base: &str, q: &str) -> Value {
    let key = format!("search|{}|{base}|{q}", site.id);
    if let Some(hit) = cache_get(&key, TTL_SEARCH) {
        return hit;
    }
    if let Some(row) = map_hit(state, site.id, "names", &name_key(q), MAP_TTL_NAME) {
        if let Some(items) = row.get("items") {
            cache_put(&key, items);
            return items.clone();
        }
    }
    let hit = match search_variants(site, base, q).await {
        Ok(got) => got,
        Err(e) => {
            return json!({
                "ok": false, "source": site.id,
                "error": format!("{} 没连上（{}）", site.label, e.why()),
            });
        }
    };
    let doc = json!(hit.iter().map(|x| x.to_json(site.id)).collect::<Vec<_>>());
    cache_put(&key, &doc);
    if !hit.is_empty() {
        map_set(
            state,
            site.id,
            "names",
            &name_key(q),
            json!({"at": now_secs(), "items": doc}),
        );
    }
    doc
}

/// 首屏搜索预算：到点就返回，慢源留在后台跑完（跑完照常落缓存）。
const SEARCH_BUDGET: Duration = Duration::from_millis(2500);
/// 首个非空结果回来后再收其他源多久。
const SEARCH_TAIL: Duration = Duration::from_millis(600);

async fn search_all(state: Arc<AppState>, q: &str, limit: usize) -> Value {
    if !any_source_enabled(state.as_ref()) {
        return json!({"ok": false, "code": "onsrc_closed", "error": "在线源已关闭"});
    }
    /* 先到先用：每个源都 tokio::spawn（**不是** JoinSet —— JoinSet 在函数返回时
       drop 会 abort 没跑完的任务，缓存就写不进去了），结果走 mpsc 收。
       首个非空结果回来后再开 600ms 尾随窗口；总预算 2.5s，到点就返回。
       没回来的源留在后台跑完，第二次搜索直接命中缓存。 */
    let (tx, mut rx) = tokio::sync::mpsc::channel::<(&'static str, Value)>(8);
    let mut left: Vec<&'static str> = Vec::new();
    for site in sites::SITES {
        if !source_enabled(state.as_ref(), site.id) {
            continue;
        }
        left.push(site.id);
        let st = state.clone();
        let qq = q.to_string();
        let tx = tx.clone();
        tokio::spawn(async move {
            let base = base_of(&st, site);
            let got = search_one(&st, site, &base, &qq).await;
            let _ = tx.send((site.id, got)).await;
        });
    }
    drop(tx);
    let mut boxed: HashMap<&'static str, Vec<Value>> = HashMap::new();
    let deadline = Instant::now() + SEARCH_BUDGET;
    let mut tail: Option<Instant> = None;
    loop {
        let now = Instant::now();
        let when = tail.map_or(deadline, |t| t.min(deadline));
        if now >= when {
            break;
        }
        match tokio::time::timeout(when - now, rx.recv()).await {
            Err(_) => break,               /* 预算或尾随窗口到点：先返回已到的 */
            Ok(None) => break,             /* 所有源都回完了 */
            Ok(Some((id, doc))) => {
                left.retain(|x| *x != id);
                let items = doc
                    .as_array()
                    .cloned()
                    .or_else(|| doc.get("items").and_then(Value::as_array).cloned())
                    .unwrap_or_default();
                if !items.is_empty() && tail.is_none() {
                    tail = Some(Instant::now() + SEARCH_TAIL);
                }
                boxed.insert(id, items);
            }
        }
    }
    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for site in sites::SITES {
        let sid = site.id;
        let items = boxed.remove(sid).unwrap_or_default();
        for it in items {
            let k = name_key(it.get("title").and_then(Value::as_str).unwrap_or(""));
            if k.is_empty() {
                continue;
            }
            match seen.get(&k).copied() {
                None => {
                    let mut v = it;
                    if let Some(o) = v.as_object_mut() {
                        o.insert("source".into(), json!(sid));
                        o.insert("sources".into(), json!([sid]));
                    }
                    seen.insert(k, out.len());
                    out.push(v);
                }
                Some(idx) => {
                    if let Some(o) = out[idx].as_object_mut() {
                        let list = o.entry("sources").or_insert_with(|| json!([]));
                        if let Some(a) = list.as_array_mut() {
                            if !a.iter().any(|x| x.as_str() == Some(sid)) {
                                a.push(json!(sid));
                            }
                        }
                    }
                }
            }
        }
    }
    let total = out.len();
    out.truncate(limit);
    json!({
        "ok": true, "source": "", "items": out, "total": total,
        /* 只给诊断用（前端不显示）：哪些源没赶上这次预算 */
        "partial": !left.is_empty(), "pending": left,
        "site": base_of(&state, sites::site(source_of(&state)).unwrap_or(&sites::SITES[0])),
        "sources": sites::SITES.iter()
            .filter(|s| source_enabled(state.as_ref(), s.id))
            .map(|s| s.id)
            .collect::<Vec<_>>(),
    })
}

pub async fn search(state: Arc<AppState>, q: &str, limit: usize, source: &str) -> Value {
    let q = q.trim();
    if q.is_empty() {
        return json!({"ok": false, "error": "没给要搜的番名"});
    }
    let limit = limit.clamp(1, 200);
    let want = source.trim();
    if want.is_empty() {
        return search_all(state, q, limit).await;
    }
    let Some(site) = pick_site(&state, want) else {
        return bad_source(&state, want);
    };
    let base = base_of(&state, site);
    let doc = search_one(&state, site, &base, q).await;
    if doc.get("ok").and_then(Value::as_bool) == Some(false) {
        return doc;
    }
    let mut items = doc.as_array().cloned().unwrap_or_default();
    let total = items.len();
    items.truncate(limit);
    json!({"ok": true, "source": site.id, "items": items, "total": total, "site": base})
}

