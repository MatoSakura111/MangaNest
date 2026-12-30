use super::*;

/// 季度表缓存 6 小时：这数据一天才变一次。
pub(super) const SEASON_TTL: f64 = 6.0 * 3600.0;

/// 榜单缓存 12 小时。
pub(super) const SHELF_TTL: f64 = 12.0 * 3600.0;

/// 榜单一次拼几个请求。四并发两批跑完 8 页，避免挤爆本地代理或触发上游限流。
pub(super) const SHELF_FANOUT: usize = 4;

/// 榜单口径版本：3 = 三榜均补齐到 250 部（老 100 部缓存作为 stale 触发后台升级）。
pub(super) const SHELF_RECIPE: u64 = 3;

/// 「经典老番」划线：今年 - 5 年。**别写死年份** —— 写死过两年就变成"十几年前"。
pub(super) const CLASSIC_YEARS_AGO: i64 = 5;

/// 每集放送日期的缓存时长。
pub(super) const AIRED_TTL: f64 = 6.0 * 3600.0;

/// 标签搜索结果缓存 30 分钟。
pub(super) const TAG_TTL: f64 = 30.0 * 60.0;

/// 一页多少条。**实测**`/v0/search/subjects`
/// 的 limit 传 20 / 30 / 50 / 100，返回的 `data` 都只有 20 条 —— 一页就是 20，
/// 分页只能按 20 走。以前写 `limit=12`，界面看到的就是"一个标签只有 12 部"。
pub(super) const TAG_PAGE: usize = 20;

/// 面板最多铺多少条：5 页。 定的上限（再多也就没人翻了）。
pub(super) const TAG_MAX: usize = 1000;

/// 标签缓存的**口径版本**。改了分页 / 排序 / 过滤就必须 +1，否则老缓存会按
/// 同一个 key 一直压着新结果 —— 和封面 COVER_RECIPE 同一课。
/// 3：按 offset 分页 + 多因素加权排序（2 是"50 条整包"那版）。
pub(super) const TAG_RECIPE: u32 = 3;

/// 磁盘上的标签结果留 30 天：断网/重启后先端上次的列表，别让页面空着。
pub(super) const TAG_STALE_TTL: f64 = 30.0 * 24.0 * 3600.0;

pub(super) const UA: &str = "MangaNest/0.1.0 (local anime library)";

/// 内存缓存：`(取到的时间, doc)`。
pub(super) static SEASON: Lazy<Mutex<(f64, Option<Value>)>> = Lazy::new(|| Mutex::new((0.0, None)));

pub(super) static SHELF: Lazy<Mutex<(f64, Option<Value>)>> = Lazy::new(|| Mutex::new((0.0, None)));

/// 后台榜单刷新及其期间收到的补取信号；失败时只按补取信号接一次，不常驻轮询。
pub(super) static SHELF_BUILDING: AtomicBool = AtomicBool::new(false);
pub(super) static SHELF_REFRESH_REQUESTED: AtomicBool = AtomicBool::new(false);

/// 后台重取中的标记：一次只跑一个，用户反复点开面板不会叠出十几份请求。
pub(super) static REFRESHING: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

/// 每集放送日期：`(time, sid → (已放送, 总数))`。
pub(super) static AIRED: Lazy<Mutex<(f64, HashMap<u64, (u32, u32)>)>> =
    Lazy::new(|| Mutex::new((0.0, HashMap::new())));

/// 追更计算是否在跑（并发点进来只算一次）。
pub(super) static UPD_BUSY: AtomicBool = AtomicBool::new(false);

/// 标签搜索：同一个标签点来点去不该每次都打 Bangumi。
pub(super) static TAG_CACHE: Lazy<Mutex<HashMap<String, (f64, Value)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// 标签内存缓存条数上限：与磁盘落盘口径一致，只留最近 300 条。
pub(super) const TAG_MEM_MAX: usize = 300;

/// 按取到时间保留最新 `max` 条（时间相同时顺序不定，不影响正确性）。
pub(super) fn tag_cache_trim(g: &mut HashMap<String, (f64, Value)>, max: usize) {
    if g.len() <= max {
        return;
    }
    let mut rows: Vec<(String, f64)> = g.iter().map(|(k, (at, _))| (k.clone(), *at)).collect();
    rows.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    for (k, _) in rows.into_iter().skip(max) {
        g.remove(&k);
    }
}

/// 写入一条标签缓存并维持条数上限。
pub(super) fn tag_cache_put(
    g: &mut HashMap<String, (f64, Value)>,
    key: String,
    at: f64,
    v: Value,
) {
    g.insert(key, (at, v));
    tag_cache_trim(g, TAG_MEM_MAX);
}

pub(super) fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub(super) fn tag_cache_path(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("anime_tag_cache.json")
}

/// 磁盘缓存只在**内存没命中**时读一次；不覆盖内存里更新的结果。
pub(super) fn tag_disk_load(state: &AppState) {
    let Ok(txt) = std::fs::read_to_string(tag_cache_path(state)) else {
        return;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&txt) else {
        return;
    };
    let mut g = TAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    for (k, row) in map {
        let at = row.get("at").and_then(Value::as_f64).unwrap_or(0.0);
        let out = row.get("out").cloned().unwrap_or(Value::Null);
        let has_items = out
            .get("items")
            .and_then(Value::as_array)
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        if has_items {
            g.entry(k).or_insert((at, out));
        }
    }
    tag_cache_trim(&mut g, TAG_MEM_MAX);
}

/// 只留最近 300 个标签，避免缓存文件无限长；atomic_json 负责原子落盘。
pub(super) fn tag_disk_save(state: &AppState) {
    let g = TAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let mut rows: Vec<(String, f64, Value)> = g
        .iter()
        .map(|(k, (at, out))| (k.clone(), *at, out.clone()))
        .collect();
    drop(g);
    rows.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    rows.truncate(300);
    let mut map = serde_json::Map::new();
    for (k, at, out) in rows {
        map.insert(k, json!({"at": at, "out": out}));
    }
    let _ = mh_core::atomic::atomic_json(&tag_cache_path(state), &Value::Object(map), None);
}

pub(super) fn season_path(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("anime_season.json")
}

pub(super) fn shelf_path(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("anime_shelf.json")
}

pub(super) fn updates_path(state: &AppState) -> std::path::PathBuf {
    state.data_dir.join("anime_updates.json")
}

/// 官方连不上时的镜像（同一套 API，数据一致）。
pub(super) fn mirror_url(url: &str) -> Option<String> {
    if url.contains("api.bgm.tv") {
        Some(url.replace("api.bgm.tv", "bgmapi.anibt.net"))
    } else {
        None
    }
}

/// 取一个 Bangumi JSON：先官方、失败再镜像；两条都不行才报错。
/// 供 `anime_aired` 复用（同一套"官方失败换镜像"逻辑，别抄第二份）。
pub(crate) async fn bgm_json_pub(
    state: &Arc<AppState>,
    url: &str,
    timeout: u64,
) -> Result<Value, String> {
    bgm_json(state, url, timeout).await
}

/// Bangumi API 的尝试顺序：镜像优先、官方兜底。两者是同一套 API，数据一致；
/// 国内官方域名不稳，镜像通常先回。
pub(super) fn bgm_url_order(url: &str) -> Vec<String> {
    match mirror_url(url) {
        Some(m) => vec![m, url.to_string()],
        None => vec![url.to_string()],
    }
}

/// GET / POST 共用的 Bangumi 请求：同一套源顺序、同一套错误口径。
pub(super) async fn bgm_request(
    state: &Arc<AppState>,
    method: &str,
    url: &str,
    payload: Option<&Value>,
    timeout: u64,
) -> Result<Value, String> {
    let cfg = state.config();
    let tr = state.cloud.transport(&cfg, timeout).await;
    let body = match payload {
        Some(v) => serde_json::to_vec(v).map_err(|e| e.to_string())?,
        None => Vec::new(),
    };
    let mut last = String::from("网络不通");
    for u in bgm_url_order(url) {
        let mut headers = vec![
            ("accept".into(), "application/json".into()),
            ("user-agent".into(), UA.into()),
        ];
        if payload.is_some() {
            headers.push(("content-type".into(), "application/json".into()));
        }
        let resp = tr
            .send(HttpRequest {
                method: method.into(),
                url: u,
                headers,
                body: body.clone(),
            })
            .await;
        match resp {
            Ok(r) if r.ok() => {
                return serde_json::from_slice(&r.body).map_err(|e| format!("返回不是 JSON：{e}"));
            }
            Ok(r) => last = format!("HTTP {}", r.status),
            // ⚠ 不许把完整 URL 打出去（日志里会有用户网络细节），只留原因
            Err(e) => last = e.to_string(),
        }
    }
    Err(last)
}

pub(super) async fn bgm_json(state: &Arc<AppState>, url: &str, timeout: u64) -> Result<Value, String> {
    bgm_request(state, "GET", url, None, timeout).await
}

/// POST 版 Bangumi JSON（v0 搜索是 POST + JSON body），与 GET 共用同一条请求路径。
pub(super) async fn bgm_post(
    state: &Arc<AppState>,
    url: &str,
    payload: &Value,
    timeout: u64,
) -> Result<Value, String> {
    bgm_request(state, "POST", url, Some(payload), timeout).await
}

/// 标签列表的排序权重：**不是**一条评分直线，评分只占七成。
///
/// - 质量：贝叶斯平均 `(v·R + m·C) / (v + m)`，m = 300 票、C = 6.8 分。
///   10 个人打 9.5 的冷门番不会顶到 8.0 分 / 3 万票的头上。
/// - 人气：`log10(1 + 收藏 + 在看) / 5`，1 万≈0.8、10 万=1.0。
/// - `0.7 * 质量 + 0.3 * 人气`。
///
/// 只用 Bangumi 返回里现成的字段（`rating.total` / `rating.score` /
/// `collection.collect` / `collection.doing`），缺了就按 0 算。
/// 这不是推荐算法，只是别让列表被单一评分绑死。
pub(super) fn tag_weight(it: &Value) -> f64 {
    let score = it
        .pointer("/rating/score")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let voters = it
        .pointer("/rating/total")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let collect = it
        .pointer("/collection/collect")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let doing = it
        .pointer("/collection/doing")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    const M: f64 = 300.0; // 先验票数：票数少的高分会被拉回均值
    const C: f64 = 6.8; // 先验均值：动画条目的大致中位分
    let bayes = if voters > 0.0 {
        (voters * score + M * C) / (voters + M)
    } else {
        C
    };
    let heat = ((1.0 + collect + doing).log10() / 5.0).min(1.0);
    0.7 * (bayes / 10.0) + 0.3 * heat
}

/// 把 Bangumi 条目整理为标签页卡片，并按热度与评分排序。
pub(super) fn tag_items(doc: &Value) -> Vec<Value> {
    let mut scored: Vec<(f64, Value)> = doc
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| {
            let sid = item.get("id")?.as_u64()?;
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            let cn = item.get("name_cn").and_then(Value::as_str).unwrap_or("");
            let title = if cn.trim().is_empty() { name } else { cn };
            if title.trim().is_empty() {
                return None;
            }
            let cover = item
                .pointer("/images/large")
                .or_else(|| item.pointer("/images/common"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let date = item.get("date").and_then(Value::as_str).unwrap_or("");
            let year = date.get(..4).unwrap_or("");
            let desc: String = item
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(1200)
                .collect();
            let tags = item
                .get("tags")
                .and_then(Value::as_array)
                .map(|a| a.iter().take(12).cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            let weight = tag_weight(&item);
            Some((
                weight,
                json!({
                    "sid": sid, "title": title, "name": name, "name_cn": cn,
                    "cover": cover, "year": year,
                    "score": item.pointer("/rating/score").and_then(Value::as_f64).unwrap_or(0.0),
                    "platform": item.get("platform").and_then(Value::as_str).unwrap_or(""),
                    "kind": item.get("platform").and_then(Value::as_str).unwrap_or(""),
                    "desc": desc, "tags": tags,
                    "eps": item.get("eps").and_then(Value::as_u64).unwrap_or(0),
                }),
            ))
        })
        .collect();
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored.into_iter().map(|(_, item)| item).collect()
}

/// `POST /api/anime/tag {"tag","offset"}` —— 按 Bangumi 标签找番（详情卡左栏的标签跳转）。
///
/// 源站只按标题搜，没有标签；所以这条路只读 Bangumi（评分同一条通道）。
/// **一页 20 条**（接口上限，不是我们选的），前端按 offset 连拉凑到 100 条。
/// 返回 `{ok, tag, items, offset, total, hasMore}`；
/// 点一部直接走在线看，不需要先有本地卡片。
pub async fn post_tag(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let doc: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let tag = doc
        .get("tag")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if tag.is_empty() || tag.chars().count() > 30 {
        return axum::Json(json!({"ok": false, "error": "标签不对"})).into_response();
    }
    /* offset 由前端逐页带上来（0/20/40/60/80）；越界夹回最后一页。 */
    let offset = doc.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let offset = offset.min(TAG_MAX.saturating_sub(TAG_PAGE));
    /* 缓存 key = 口径版本 + 页码：改了分页 / 排序就是一个新 key，老结果作废。 */
    let ckey = format!("{tag}#{TAG_RECIPE}#{offset}");
    /* 随包预烤标签页（web/prebaked/tags/<sha1(tag) 前 12 位>.json）：本地读盘 0ms 返回。 */
    if offset == 0 {
        use sha1::Digest as _;
        let key = {
            let mut h = sha1::Sha1::new();
            h.update(tag.as_bytes());
            h.finalize().iter().take(6).map(|b| format!("{b:02x}")).collect::<String>()
        };
        let p = state
            .web_root
            .join("prebaked")
            .join("tags")
            .join(format!("{key}.json"));
        if let Ok(txt) = std::fs::read_to_string(&p) {
            if let Ok(mut v) = serde_json::from_str::<Value>(&txt) {
                if v.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                    /* 安装包不带 covers/：预烤标签的 `/prebaked/covers/...` 要回落到上游原图。 */
                    if !local_prebaked_covers(&state) {
                        use_remote_prebaked_covers(&mut v);
                    }
                    {
                        let mut g = TAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                        tag_cache_put(&mut g, ckey.clone(), now(), v.clone());
                    }
                    return axum::Json(v).into_response();
                }
            }
        }
    }
    {
        let g = TAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, v)) = g.get(&ckey) {
            if now() - *at < TAG_TTL {
                return axum::Json(v.clone()).into_response();
            }
        }
    }
    /* 内存没命中：先看磁盘缓存。上次取到的结果重启后也能秒开。 */
    tag_disk_load(&state);
    {
        let g = TAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, v)) = g.get(&ckey) {
            if now() - *at < TAG_TTL {
                return axum::Json(v.clone()).into_response();
            }
        }
    }
    let payload = json!({
        "keyword": "",
        "filter": {"type": [2], "tag": [tag.clone()], "nsfw": false},
        "sort": "heat"
    });
    let url = format!("https://api.bgm.tv/v0/search/subjects?limit={TAG_PAGE}&offset={offset}");
    let out = match bgm_post(&state, &url, &payload, 8).await {
        Ok(d) => {
            let items = tag_items(&d);
            let total = d.get("total").and_then(Value::as_u64).unwrap_or(0) as usize;
            let total = total.max(offset + items.len());
            let has_more = offset + TAG_PAGE < total && offset + TAG_PAGE < TAG_MAX;
            let out = json!({
                "ok": true, "tag": tag, "items": items,
                "offset": offset, "total": total, "hasMore": has_more
            });
            {
                let mut g = TAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                tag_cache_put(&mut g, ckey.clone(), now(), out.clone());
            }
            tag_disk_save(&state);
            out
        }
        Err(e) => {
            /* 网络失败：磁盘里还有 30 天内的旧列表就先端出去，别让页面空着。 */
            let stale = TAG_CACHE
                .lock()
                .unwrap_or_else(|x| x.into_inner())
                .get(&ckey)
                .cloned();
            match stale {
                Some((at, v)) if now() - at < TAG_STALE_TTL => json!({
                    "ok": true, "tag": tag, "stale": true,
                    "warn": "网络不通，显示上次缓存",
                    "items": v.get("items").cloned().unwrap_or_else(|| json!([])),
                }),
                _ => json!({"ok": false, "tag": tag, "error": format!("标签搜索失败：{e}")}),
            }
        }
    };
    axum::Json(out).into_response()
}
/// `POST /api/anime/subject {"name"}` —— 番名 → Bangumi 标签 / 分数 / 封面。
/// 搜索页的在线看面板没有本地卡片，靠这条补左栏标签和缺失的缩略图。
pub async fn post_subject(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let doc: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let name = doc
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let sid = doc.get("sid").and_then(crate::anime_scores::parse_bind_sid);
    axum::Json(state.scores.subject(&state, &name, sid).await).into_response()
}


/// 盘点一个在传任务（给"追更"用：`sid` 拉每集放送日期）。
pub(super) async fn aired_episodes(state: &Arc<AppState>, sid: u64) -> (u32, u32) {
    {
        let g = AIRED.lock().unwrap_or_else(|e| e.into_inner());
        if now() - g.0 < AIRED_TTL {
            if let Some(v) = g.1.get(&sid) {
                return *v;
            }
        }
    }
    let url = format!("https://api.bgm.tv/v0/episodes?subject_id={sid}&type=0&limit=100&offset=0");
    let val = match bgm_json(state, &url, 10).await {
        Ok(doc) => {
            let today = clock::today();
            let arr = doc
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let got = arr
                .iter()
                .filter(|e| {
                    let air = e
                        .get("airdate")
                        .and_then(Value::as_str)
                        .unwrap_or("9999")
                        .chars()
                        .take(10)
                        .collect::<String>();
                    air <= today
                })
                .filter_map(|e| e.get("sort").and_then(Value::as_u64))
                .max()
                .unwrap_or(0) as u32;
            (got, arr.len() as u32)
        }
        Err(_) => (0, 0),
    };
    let mut g = AIRED.lock().unwrap_or_else(|e| e.into_inner());
    if now() - g.0 >= AIRED_TTL {
        *g = (now(), HashMap::new());
    }
    g.1.insert(sid, val);
    val
}

/// `/calendar` 的原始 doc → 前端要的 `{ok, days:[{cn, items:[…]}], at}`。
pub(super) fn season_doc(raw: &Value) -> Value {
    let mut days = Vec::new();
    for d in raw.as_array().cloned().unwrap_or_default() {
        let cn = d
            .get("weekday")
            .and_then(|w| w.get("cn"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut items = Vec::new();
        for it in d
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            let imgs = it.get("images").cloned().unwrap_or_else(|| json!({}));
            let pick = ["large", "common", "medium"]
                .iter()
                .find_map(|k| imgs.get(*k).and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
            let score = it
                .get("rating")
                .and_then(|r| r.get("score"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let id = it.get("id").cloned().unwrap_or(Value::Null);
            let name = it
                .get("name_cn")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| it.get("name").and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
            let url = it
                .get("url")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("https://bgm.tv/subject/{}", id));
            items.push(json!({
                "id": id, "name": name,
                "jp": it.get("name").and_then(Value::as_str).unwrap_or(""),
                "score": score, "cover": pick, "url": url,
            }));
        }
        days.push(json!({"cn": cn, "items": items}));
    }
    json!({"ok": true, "days": days, "at": clock::md_hm()})
}

/// 盘上的季度表 → `(fresh, backup)`。`ts` 不往外交（前端不用）。
pub(super) fn season_from_disk(state: &AppState) -> (Option<Value>, Option<Value>) {
    let Ok(raw) = std::fs::read(season_path(state)) else {
        return (None, None);
    };
    let Ok(mut doc) = serde_json::from_slice::<Value>(&raw) else {
        return (None, None);
    };
    let ts = doc.get("ts").and_then(Value::as_f64).unwrap_or(0.0);
    let has = doc
        .get("days")
        .and_then(Value::as_array)
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if !has || doc.get("via").and_then(Value::as_str) == Some("anilist") {
        return (None, None);
    }
    if let Some(o) = doc.as_object_mut() {
        o.remove("ts");
    }
    if now() - ts < SEASON_TTL {
        return (Some(doc), None);
    }
    (None, Some(doc))
}
