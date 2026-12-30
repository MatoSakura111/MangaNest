use super::*;

/// 后台重取（**不 await**：它内部要再走一遍 `season_calendar`，
/// 若这里返回 Future 并 await 就会构成异步递归，类型都编不出来）。
pub(super) fn refresh_later(state: Arc<AppState>, name: &'static str) {
    {
        let mut g = REFRESHING.lock().unwrap_or_else(|e| e.into_inner());
        if !g.insert(name.to_string()) {
            return;
        }
    }
    tokio::spawn(async move {
        // force 走一遍全流程；失败无所谓 —— 旧表已经在页面上
        let _ = match name {
            "season" => season_calendar(Arc::clone(&state), true, false).await,
            _ => shelf(Arc::clone(&state), true, false).await,
        };
        REFRESHING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(name);
    });
}

/// 供 `anime_aired` 复用：按番名在本周表里找条目。
pub(crate) async fn season_calendar_pub(state: Arc<AppState>) -> Value {
    season_calendar(state, false, true).await
}

/// 本地是否有随包预烤封面。安装包刻意不带 `web/prebaked/covers/`（255MB），
/// 只有自用构建 / 开发目录里才有。
pub(super) fn local_prebaked_covers(state: &AppState) -> bool {
    let dir = state.web_root.join("prebaked").join("covers");
    std::fs::read_dir(dir)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

/// 预烤文档（当季 / 三榜 / 标签）的封面在本地缺图时回落到 `cover_remote`。
///
/// 预烤 JSON 里 `cover` 是 `/prebaked/covers/<name>`（本地静态路径），
/// `cover_remote` 是改写前的上游原图地址。安装包没有本地封面时直接返回
/// `/prebaked/...` 会 404，整排封面空白；换成上游地址后前端走 `/api/anime/pic`
/// 代理（镜像竞速 + 落盘缓存），第二次打开就是本地命中。
/// 返回被改写的条数（诊断/测试用）。
pub(super) fn use_remote_prebaked_covers(doc: &mut Value) -> usize {
    fn fix(it: &mut Value) -> bool {
        let Some(o) = it.as_object_mut() else {
            return false;
        };
        let local = o.get("cover").and_then(Value::as_str).unwrap_or("");
        if !local.starts_with("/prebaked/covers/") {
            return false;
        }
        let remote = o
            .get("cover_remote")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !(remote.starts_with("http://") || remote.starts_with("https://")) {
            return false;
        }
        o.insert("cover".into(), Value::String(remote.to_string()));
        true
    }
    fn fix_items(items: &mut [Value]) -> usize {
        let mut n = 0;
        for it in items.iter_mut() {
            if fix(it) {
                n += 1;
            }
        }
        n
    }
    let mut n = 0;
    if let Some(days) = doc.get_mut("days").and_then(Value::as_array_mut) {
        for d in days {
            if let Some(items) = d.get_mut("items").and_then(Value::as_array_mut) {
                n += fix_items(items);
            }
        }
    }
    if let Some(groups) = doc.get_mut("groups").and_then(Value::as_object_mut) {
        for k in ["recommend", "classic", "top"] {
            if let Some(items) = groups
                .get_mut(k)
                .and_then(|g| g.get_mut("items"))
                .and_then(Value::as_array_mut)
            {
                n += fix_items(items);
            }
        }
    }
    if let Some(items) = doc.get_mut("items").and_then(Value::as_array_mut) {
        n += fix_items(items);
    }
    n
}

pub(crate) fn prebaked_doc(state: &AppState, name: &str) -> Option<Value> {
    let raw = std::fs::read(state.web_root.join("prebaked").join(name)).ok()?;
    let mut doc: Value = serde_json::from_slice(&raw).ok()?;
    if doc.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    if !local_prebaked_covers(state) {
        use_remote_prebaked_covers(&mut doc);
    }
    Some(doc)
}

/// 从预烤文档里收集首屏要显示的封面（远程地址才收），去重后最多 `max` 张。
fn collect_cover_urls(docs: &[Value], max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    fn push(it: &Value, out: &mut Vec<String>, seen: &mut HashSet<String>) {
        let u = it.get("cover").and_then(Value::as_str).unwrap_or("");
        if (u.starts_with("http://") || u.starts_with("https://")) && seen.insert(u.to_string()) {
            out.push(u.to_string());
        }
    }
    for doc in docs {
        if let Some(days) = doc.get("days").and_then(Value::as_array) {
            for d in days {
                if let Some(items) = d.get("items").and_then(Value::as_array) {
                    for it in items {
                        push(it, &mut out, &mut seen);
                    }
                }
            }
        }
        if let Some(groups) = doc.get("groups").and_then(Value::as_object) {
            for k in ["recommend", "classic", "top"] {
                if let Some(items) = groups
                    .get(k)
                    .and_then(|g| g.get("items"))
                    .and_then(Value::as_array)
                {
                    for it in items {
                        push(it, &mut out, &mut seen);
                    }
                }
            }
        }
        if out.len() >= max {
            break;
        }
    }
    out.truncate(max);
    out
}

/// 后台低并发预热首屏封面（2 路、逐张带间隔；已落盘跳过）：安装包首屏封面走远程代理。
async fn warm_discover_covers(state: &Arc<AppState>, urls: Vec<String>) {
    let todo: Vec<String> = urls
        .into_iter()
        .filter(|u| !state.covers.fit_cached(state, u, 480))
        .collect();
    if todo.is_empty() {
        return;
    }
    let workers = 2.min(todo.len());
    let mut chunks: Vec<Vec<String>> = (0..workers).map(|_| Vec::new()).collect();
    for (i, u) in todo.into_iter().enumerate() {
        chunks[i % workers].push(u);
    }
    let mut set = tokio::task::JoinSet::new();
    for chunk in chunks {
        let st = Arc::clone(state);
        set.spawn(async move {
            for u in chunk {
                let _ = st.covers.pic(&st, &u, 480, false).await;
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            }
        });
    }
    while set.join_next().await.is_some() {}
}

/// 发现页封面预热只跑一次（首次请求发现接口时触发）。
static DISCOVER_COVERS_WARMED: AtomicBool = AtomicBool::new(false);

pub(super) async fn season_calendar(state: Arc<AppState>, force: bool, allow_stale: bool) -> Value {
    if !force {
        let g = SEASON.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(doc) = &g.1 {
            if now() - g.0 < SEASON_TTL {
                return doc.clone();
            }
        }
    }
    let (fresh, backup) = if force {
        (None, None)
    } else {
        season_from_disk(&state)
    };
    if let Some(doc) = fresh {
        let mut g = SEASON.lock().unwrap_or_else(|e| e.into_inner());
        *g = (now(), Some(doc.clone()));
        return doc;
    }
    if allow_stale {
        if let Some(mut b) = backup.clone().or_else(|| prebaked_doc(&state, "bgm-season.json")) {
            if let Some(o) = b.as_object_mut() {
                o.insert("stale".into(), json!(true));
            }
            refresh_later(Arc::clone(&state), "season");
            return b;
        }
    }

    match bgm_json(&state, "https://api.bgm.tv/calendar", 15).await {
        Ok(raw) => {
            let doc = season_doc(&raw);
            {
                let mut g = SEASON.lock().unwrap_or_else(|e| e.into_inner());
                *g = (now(), Some(doc.clone()));
            }
            save_doc(&season_path(&state), &doc);
            doc
        }
        Err(why) => {
            // 手上有旧表就先给旧的：过期也比空白强
            let old = {
                let g = SEASON.lock().unwrap_or_else(|e| e.into_inner());
                g.1.clone().or(backup)
            };
            match old {
                Some(mut d) => {
                    if let Some(o) = d.as_object_mut() {
                        o.insert("stale".into(), json!(true));
                        o.insert("error".into(), json!(format!("Bangumi 连不上：{why}")));
                    }
                    d
                }
                None => json!({
                    "ok": false, "days": [], "at": "",
                    "error": format!("Bangumi 连不上：{why}")
                }),
            }
        }
    }
}

/// 首次请求发现接口时按需预热首屏封面（只跑一次）。
/// 放送表/榜单由请求路径自己拉取并缓存，这里只补本地缺图的远程封面。
pub(crate) fn warm_covers(state: Arc<AppState>) {
    if DISCOVER_COVERS_WARMED.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        /* 安装包不带 covers/，三榜与当季的封面要经 /api/anime/pic 代理取；
           进入发现页时先取前 40 多张落盘，后续由 /api/anime/pic 按需补齐。 */
        let mut docs = Vec::new();
        if let Some(d) = prebaked_doc(&state, "bgm-season.json") {
            docs.push(d);
        }
        if let Some(d) = prebaked_doc(&state, "bgm-shelf.json") {
            docs.push(d);
        }
        warm_discover_covers(&state, collect_cover_urls(&docs, 44)).await;
    });
}

/// 落盘时带上 `ts`（共用同一份缓存时按时间戳判断新旧）。
pub(super) fn save_doc(path: &std::path::Path, doc: &Value) {
    let mut d = doc.clone();
    if let Some(o) = d.as_object_mut() {
        o.insert("ts".into(), json!(now()));
    }
    let _ = mh_core::atomic::atomic_json(path, &d, None);
}

pub(super) fn subject_item(it: &Value) -> Value {
    let imgs = it.get("images").cloned().unwrap_or_else(|| json!({}));
    let pick = ["large", "common", "medium"]
        .iter()
        .find_map(|k| imgs.get(*k).and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let name_cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("");
    let name = if name_cn.is_empty() {
        it.get("name").and_then(Value::as_str).unwrap_or("")
    } else {
        name_cn
    };
    json!({
        "id": it.get("id").cloned().unwrap_or(Value::Null),
        "name": name,
        "jp": it.get("name").and_then(Value::as_str).unwrap_or(""),
        "date": it.get("date").and_then(Value::as_str).unwrap_or("").chars().take(10).collect::<String>(),
        "score": it.get("rating").and_then(|r| r.get("score")).and_then(Value::as_f64).unwrap_or(0.0),
        "rank": it.get("rating").and_then(|r| r.get("rank")).and_then(Value::as_u64).unwrap_or(0),
        "votes": it.get("rating").and_then(|r| r.get("total")).and_then(Value::as_u64).unwrap_or(0),
        "collect": it.get("collection").and_then(|c| c.get("collect")).and_then(Value::as_u64).unwrap_or(0),
        "cover": pick,
    })
}

/// 放送日期 → 季度标签（1/4/7/10 月番，不是自然季度）。
pub(super) fn quarter_of(date: &str) -> String {
    let b = date.as_bytes();
    if b.len() < 7 || b[4] != b'-' {
        return "日期未定".into();
    }
    let (Ok(y), Ok(m)) = (date[0..4].parse::<i64>(), date[5..7].parse::<i64>()) else {
        return "日期未定".into();
    };
    let start = if m <= 3 {
        1
    } else if m <= 6 {
        4
    } else if m <= 9 {
        7
    } else {
        10
    };
    format!("{y} 年 {start} 月番")
}

pub(super) fn quarter_key(label: &str) -> (i64, i64) {
    let mut it = label.split(' ');
    let y = it.next().and_then(|x| x.parse::<i64>().ok()).unwrap_or(0);
    let m = it.nth(1).and_then(|x| x.parse::<i64>().ok()).unwrap_or(0);
    (y, m)
}

/// 先按季度聚合再排 —— 榜单按评分排、日期是乱的，顺着切会切出几十个碎组。
pub(super) fn quarters_of(items: &[Value]) -> Vec<Value> {
    let mut buckets: HashMap<String, Vec<Value>> = HashMap::new();
    for it in items {
        let lab = quarter_of(it.get("date").and_then(Value::as_str).unwrap_or(""));
        buckets.entry(lab).or_default().push(it.clone());
    }
    let mut labels: Vec<String> = buckets.keys().cloned().collect();
    labels.sort_by_key(|l| quarter_key(l));
    labels.reverse();
    labels
        .into_iter()
        .map(|lab| json!({"label": lab, "items": buckets.remove(&lab).unwrap_or_default()}))
        .collect()
}

pub(super) fn years_of(items: &[Value]) -> Vec<Value> {
    let mut buckets: HashMap<String, Vec<Value>> = HashMap::new();
    for it in items {
        let d = it.get("date").and_then(Value::as_str).unwrap_or("");
        let y = if d.len() >= 4 {
            &d[0..4]
        } else {
            "年份未定"
        };
        buckets.entry(y.to_string()).or_default().push(it.clone());
    }
    // 数字年份倒序；「年份未定」这类非数字**放最后**（按字符倒序会把它顶到最前）
    let mut years: Vec<i64> = Vec::new();
    let mut others: Vec<String> = Vec::new();
    for k in buckets.keys() {
        match k.parse::<i64>() {
            Ok(v) => years.push(v),
            Err(_) => others.push(k.clone()),
        }
    }
    years.sort_unstable();
    years.reverse();
    others.sort();
    others.reverse();
    let mut out = Vec::new();
    for y in years {
        let key = y.to_string();
        out.push(json!({"label": format!("{y} 年"),
                        "items": buckets.remove(&key).unwrap_or_default()}));
    }
    for k in others {
        out.push(json!({"label": k.clone(),
                        "items": buckets.remove(&k).unwrap_or_default()}));
    }
    out
}

pub(super) fn group_of(items: Vec<Value>) -> Value {
    json!({
        "items": items.clone(),
        "quarters": quarters_of(&items),
        "years": years_of(&items),
    })
}

pub(super) async fn fetch_page(
    state: Arc<AppState>,
    offset: usize,
    query: String,
) -> Result<Vec<Value>, String> {
    let url = format!("https://api.bgm.tv/v0/subjects?type=2&limit=50&offset={offset}&{query}");
    let doc = bgm_json(&state, &url, 15).await?;
    Ok(doc
        .get("data")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(subject_item).collect())
        .unwrap_or_default())
}

pub(super) fn dedup_by_id(pages: Vec<(usize, Vec<Value>)>) -> Vec<Value> {
    let mut pages = pages;
    pages.sort_by_key(|(off, _)| *off);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (_, list) in pages {
        for it in list {
            if let Some(id) = it.get("id").and_then(Value::as_u64) {
                if !seen.insert(id) {
                    continue;
                }
            }
            out.push(it);
        }
    }
    out
}

/// 三榜一起出：每榜补齐 250 部（评分排行/经典老番从全站前 600 筛选，推荐番从近两年各取 150 合并）。
pub(super) async fn build_shelf(state: Arc<AppState>) -> (Value, Vec<String>) {
    let mut next = jobs().into_iter();
    let mut set = tokio::task::JoinSet::new();
    for _ in 0..SHELF_FANOUT {
        if let Some((key, offset, query)) = next.next() {
            let st = Arc::clone(&state);
            set.spawn(async move { (key, offset, fetch_page(st, offset, query).await) });
        }
    }
    let mut boxed: HashMap<&'static str, Vec<(usize, Vec<Value>)>> = HashMap::new();
    let mut errs = Vec::new();
    while let Some(got) = set.join_next().await {
        match got {
            Ok((key, offset, Ok(items))) => boxed.entry(key).or_default().push((offset, items)),
            Ok((key, _, Err(e))) => errs.push(format!("{key}：{e}")),
            Err(e) => errs.push(format!("抓取任务失败：{e}")),
        }
        if let Some((key, offset, query)) = next.next() {
            let st = Arc::clone(&state);
            set.spawn(async move { (key, offset, fetch_page(st, offset, query).await) });
        }
    }
    let rank = dedup_by_id(boxed.remove("rank").unwrap_or_default());
    let top: Vec<Value> = rank.iter().take(250).cloned().collect();
    let max_year = clock::year() - CLASSIC_YEARS_AGO;
    let mut classic: Vec<Value> = rank
        .iter()
        .filter(|x| {
            let y = x.get("date").and_then(Value::as_str).unwrap_or("");
            y.len() >= 4
                && y[0..4]
                    .parse::<i64>()
                    .map(|v| v <= max_year)
                    .unwrap_or(false)
        })
        .cloned()
        .collect();
    classic
        .sort_by_key(|x| std::cmp::Reverse(x.get("collect").and_then(Value::as_u64).unwrap_or(0)));
    classic.truncate(250);

    let mut fresh_pages = boxed.remove("cur").unwrap_or_default();
    for (off, items) in boxed.remove("prev").unwrap_or_default() {
        fresh_pages.push((1000 + off, items));
    }
    let mut fresh = dedup_by_id(fresh_pages);
    fresh.sort_by_key(|x| std::cmp::Reverse(x.get("collect").and_then(Value::as_u64).unwrap_or(0)));
    fresh.truncate(250);

    if top.is_empty() && classic.is_empty() && fresh.is_empty() {
        let why = errs
            .first()
            .map(|s| s.split('：').next_back().unwrap_or(s).to_string())
            .unwrap_or_else(|| "网络不通".into());
        return (
            json!({"ok": false, "at": "", "groups": {}, "errors": errs,
                   "error": format!("Bangumi 连不上：{}", why.chars().take(60).collect::<String>())}),
            errs,
        );
    }

    // 首屏两块主内容缺任何一块都算半成品：可以给前端先看，但不落盘，
    // 免得半空结果压住接下来 12 小时的刷新。
    let complete = !top.is_empty() && !fresh.is_empty();
    (
        json!({
            "ok": true, "partial": !complete, "recipe": SHELF_RECIPE, "at": clock::md_hm(),
            "groups": {
                "top": group_of(top),
                "classic": group_of(classic),
                "recommend": group_of(fresh),
            },
            "errors": errs,
        }),
        errs,
    )
}

/// 抓哪几页：全站排行前 600 条（12 页）支撑 TOP 250 与经典老番 250，
/// 今年/去年各取 150 条（各 3 页）支撑近两年推荐番 250。
/// 年份按系统当前年算，**不写死**（写死的话过一年就永远只推旧番）。
pub(super) fn jobs() -> Vec<(&'static str, usize, String)> {
    let cur = clock::year();
    let prev = cur - 1;
    vec![
        ("rank", 0, "sort=rank".to_string()),
        ("rank", 50, "sort=rank".to_string()),
        ("rank", 100, "sort=rank".to_string()),
        ("rank", 150, "sort=rank".to_string()),
        ("rank", 200, "sort=rank".to_string()),
        ("rank", 250, "sort=rank".to_string()),
        ("rank", 300, "sort=rank".to_string()),
        ("rank", 350, "sort=rank".to_string()),
        ("rank", 400, "sort=rank".to_string()),
        ("rank", 450, "sort=rank".to_string()),
        ("rank", 500, "sort=rank".to_string()),
        ("rank", 550, "sort=rank".to_string()),
        ("cur", 0, format!("sort=rank&year={cur}")),
        ("cur", 50, format!("sort=rank&year={cur}")),
        ("cur", 100, format!("sort=rank&year={cur}")),
        ("prev", 0, format!("sort=rank&year={prev}")),
        ("prev", 50, format!("sort=rank&year={prev}")),
        ("prev", 100, format!("sort=rank&year={prev}")),
    ]
}

/// 盘上的榜单 → `(fresh, backup)`。**必须有片子才算数**：
/// 断网时写下的空 groups 被当成有效，会让接下来 12 小时一直空着。
pub(super) fn shelf_from_disk(state: &AppState) -> (Option<Value>, Option<Value>) {
    let Ok(raw) = std::fs::read(shelf_path(state)) else {
        return (None, None);
    };
    let Ok(mut doc) = serde_json::from_slice::<Value>(&raw) else {
        return (None, None);
    };
    let count = |k: &str| {
        doc.get("groups")
            .and_then(|g| g.get(k))
            .and_then(|g| g.get("items"))
            .and_then(Value::as_array)
            .map(|a| a.len())
            .unwrap_or(0)
    };
    // `top` 与 `recommend` 是首屏两块的原料；只剩推荐不算有效，
    // 否则半空结果会压住接下来 12 小时的刷新。
    if count("top") == 0
        || count("recommend") == 0
        || doc.get("via").and_then(Value::as_str) == Some("anilist")
    {
        return (None, None);
    }
    let recipe_ok = doc.get("recipe").and_then(Value::as_u64) == Some(SHELF_RECIPE);
    let ts = doc.get("ts").and_then(Value::as_f64).unwrap_or(0.0);
    if let Some(o) = doc.as_object_mut() {
        o.remove("ts");
    }
    if recipe_ok && now() - ts < SHELF_TTL {
        return (Some(doc), None);
    }
    (None, Some(doc))
}

pub(super) fn pick_stale_shelf(backup: Option<Value>, prebaked: Option<Value>) -> Option<Value> {
    let backup_ok = backup
        .as_ref()
        .and_then(|d| d.get("recipe").and_then(Value::as_u64))
        == Some(SHELF_RECIPE);
    if backup_ok {
        backup.or(prebaked)
    } else {
        prebaked.or(backup)
    }
}

fn refresh_shelf_later(state: Arc<AppState>) {
    if SHELF_BUILDING.swap(true, Ordering::SeqCst) {
        SHELF_REFRESH_REQUESTED.store(true, Ordering::SeqCst);
        return;
    }
    SHELF_REFRESH_REQUESTED.store(false, Ordering::SeqCst);
    tokio::spawn(async move {
        let (doc, _errs) = build_shelf(Arc::clone(&state)).await;
        let ok = doc.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let partial = doc.get("partial").and_then(Value::as_bool).unwrap_or(false);
        if ok && !partial {
            {
                let mut g = SHELF.lock().unwrap_or_else(|e| e.into_inner());
                *g = (now(), Some(doc.clone()));
            }
            save_doc(&shelf_path(&state), &doc);
        }
        SHELF_BUILDING.store(false, Ordering::SeqCst);
        if SHELF_REFRESH_REQUESTED.swap(false, Ordering::SeqCst) && (!ok || partial) {
            refresh_shelf_later(state);
        }
    });
}

pub(super) async fn shelf(state: Arc<AppState>, force: bool, allow_stale: bool) -> Value {
    if !force {
        let g = SHELF.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(doc) = &g.1 {
            if now() - g.0 < SHELF_TTL {
                return doc.clone();
            }
        }
    }
    let (fresh, backup) = if force {
        (None, None)
    } else {
        shelf_from_disk(&state)
    };
    if let Some(doc) = fresh {
        let mut g = SHELF.lock().unwrap_or_else(|e| e.into_inner());
        *g = (now(), Some(doc.clone()));
        return doc;
    }
    if allow_stale {
        if let Some(mut b) = pick_stale_shelf(backup.clone(), prebaked_doc(&state, "bgm-shelf.json")) {
            if let Some(o) = b.as_object_mut() {
                o.insert("stale".into(), json!(true));
            }
            refresh_shelf_later(Arc::clone(&state));
            return b;
        }
    }
    if allow_stale && !force {
        if SHELF_BUILDING.load(Ordering::SeqCst) {
            SHELF_REFRESH_REQUESTED.store(true, Ordering::SeqCst);
        } else {
            refresh_shelf_later(state);
        }
        return json!({"ok": true, "partial": true, "pending": true,
                      "at": "", "groups": {}});
    }
    if SHELF_BUILDING.swap(true, Ordering::SeqCst) {
        return json!({"ok": true, "partial": true, "pending": true,
                      "at": "", "groups": {}});
    }
    let (doc, _errs) = build_shelf(Arc::clone(&state)).await;
    SHELF_BUILDING.store(false, Ordering::SeqCst);
    let ok = doc.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let partial = doc.get("partial").and_then(Value::as_bool).unwrap_or(false);
    if ok && !partial {
        {
            let mut g = SHELF.lock().unwrap_or_else(|e| e.into_inner());
            *g = (now(), Some(doc.clone()));
        }
        save_doc(&shelf_path(&state), &doc);
        doc
    } else if ok {
        // 有内容但缺块：先给前端看，不落盘；下次启动/补取会重试。
        doc
    } else {
        // 一份都没取到：有旧表就端旧表，**别把空结果记进缓存**
        match pick_stale_shelf(backup, prebaked_doc(&state, "bgm-shelf.json")) {
            Some(mut b) => {
                if let Some(o) = b.as_object_mut() {
                    o.insert("stale".into(), json!(true));
                }
                b
            }
            None => doc,
        }
    }
}
/// 这一部**现在**盘上有哪几集（现算，不吃索引快照）。
pub(super) fn local_eps(dir: &str) -> HashSet<u32> {
    let mut out = HashSet::new();
    fn walk(dir: &std::path::Path, out: &mut HashSet<u32>, depth: usize) {
        if depth > 4 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, out, depth + 1);
                continue;
            }
            let name = p
                .file_name()
                .map(|x| x.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if !anime::VIDEO_EXTS.iter().any(|x| name.ends_with(x)) {
                continue;
            }
            let (_, ep) = anime::episode_of(&name);
            if ep > 0 {
                out.insert(ep);
            }
        }
    }
    if !dir.is_empty() {
        walk(std::path::Path::new(dir), &mut out, 0);
    }
    out
}

