use super::*;

impl CoverService {
    /// 单张图取回：失败记忆 → 并发闸门 → 镜像 / 原站竞速或单发 → 熔断记账。
    ///
    /// 宽度口径镜像只支持 `/r/200`，`/r/480` 一律 400。
    /// 宽度先按 200/320/480 档归一；≤200 走 `/r/200`，>200 走 `/r/400`
    /// 再在本地压到目标档宽（原图 403）。
    pub(super) async fn fetch_image(
        &self,
        state: &Arc<AppState>,
        url: &str,
        width: u32,
        fresh: bool,
    ) -> Option<(Vec<u8>, String)> {
        let width = norm_pic_width(width);
        let fail_key = format!("{url}|{width}");
        if !fresh && self.pic_failed(&fail_key) {
            return None;
        }

        let murl = mirror_url(url, width);
        let ourl = if murl.as_deref() == Some(url) {
            None
        } else {
            Some(url.to_string())
        };
        if murl.is_none() && ourl.is_none() {
            return None;
        }

        let _permit = self.sem.acquire().await.ok()?;
        let (prefer, race, mirror_ok, origin_ok) = {
            let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
            let t = now();
            let due = t >= n.next_race;
            if due {
                n.next_race = t + PIC_RACE_SECS;
            }
            (
                n.prefer,
                due || n.prefer == Pick::Unknown,
                t >= n.mirror_down,
                t >= n.origin_down,
            )
        };

        let has_mirror = murl.is_some() && mirror_ok;
        let has_origin = ourl.is_some() && origin_ok;
        if !has_mirror && !has_origin {
            return None;
        }

        // 双线程竞速：开 VPN 时原站先回、没开时镜像先回，先成功者胜。
        // 竞速期间另一条请求被 drop（reqwest 会取消），不记失败。
        if race && has_mirror && has_origin {
            let (Some(mu), Some(ou)) = (murl.as_deref(), ourl.as_deref()) else {
                return None;
            };
            let got = self.race_image(state, mu, ou, width).await;
            if got.is_some() {
                self.note_ok(&fail_key);
            } else {
                self.note_fail(&fail_key);
            }
            return got;
        }

        // 已知网络走向：按 prefer 单发，失败再换另一条（3s + 5s = 8s 上限）。
        let order = if prefer == Pick::Origin {
            [Pick::Origin, Pick::Mirror]
        } else {
            [Pick::Mirror, Pick::Origin]
        };
        for p in order {
            let cand = match p {
                Pick::Mirror => murl.as_deref().filter(|_| mirror_ok),
                Pick::Origin => ourl.as_deref().filter(|_| origin_ok),
                Pick::Unknown => None,
            };
            let Some(cand) = cand else { continue };
            match self.fetch_image_once(state, cand, width).await {
                Ok(v) => {
                    self.note_winner(p);
                    self.note_ok(&fail_key);
                    return Some(v);
                }
                Err(FetchFail::Down) => self.note_down(p),
                Err(FetchFail::Content) => {}
            }
        }
        self.note_fail(&fail_key);
        None
    }
    /// 镜像与原站竞速；先成功的一方决定后续偏好，另一条请求被丢弃。
    pub(super) async fn race_image(
        &self,
        state: &Arc<AppState>,
        mirror: &str,
        origin: &str,
        width: u32,
    ) -> Option<(Vec<u8>, String)> {
        let m = self.fetch_image_once(state, mirror, width);
        let o = self.fetch_image_once(state, origin, width);
        tokio::pin!(m, o);
        tokio::select! {
            result = &mut m => match result {
                Ok(v) => { self.note_winner(Pick::Mirror); Some(v) }
                Err(f) => {
                    if f == FetchFail::Down { self.note_down(Pick::Mirror); }
                    match o.await {
                        Ok(v) => { self.note_winner(Pick::Origin); Some(v) }
                        Err(f) => {
                            if f == FetchFail::Down { self.note_down(Pick::Origin); }
                            None
                        }
                    }
                }
            },
            result = &mut o => match result {
                Ok(v) => { self.note_winner(Pick::Origin); Some(v) }
                Err(f) => {
                    if f == FetchFail::Down { self.note_down(Pick::Origin); }
                    match m.await {
                        Ok(v) => { self.note_winner(Pick::Mirror); Some(v) }
                        Err(f) => {
                            if f == FetchFail::Down { self.note_down(Pick::Mirror); }
                            None
                        }
                    }
                }
            },
        }
    }
    /// 失败分两类：只有真正的网络 / 链路失败才配 `note_down`。
    /// HTTP 4xx / 5xx、空响应、HTML 错误页都只是这张图的问题。
    pub(super) async fn fetch_image_once(
        &self,
        state: &Arc<AppState>,
        url: &str,
        width: u32,
    ) -> Result<(Vec<u8>, String), FetchFail> {
        /* 源站图床（ani7 / girigiri / akianime / 百度）有两个坑：
        ① UA 不是浏览器 → 403；② 证书链残缺 → 云传输一个字节都拿不到。
        所以源站图走 `onsrc_http::net_image`（浏览器 UA + 免校验 + no_proxy），
        Bangumi / 镜像仍走云传输。 */
        if let Some(r) = referer_of(url) {
            let body = crate::onsrc_http::net_image(url, Some(&r), SRC_IMAGE_TIMEOUT_SECS)
                .await
                .map_err(|e| {
                    /* net_image 的 HTTP 错误带 "HTTP 404" 前缀；其余（连不上 / 超时）才算链路。 */
                    if e.starts_with("HTTP ") {
                        FetchFail::Content
                    } else {
                        FetchFail::Down
                    }
                })?;
            if body.is_empty() || core_covers::is_image(&body).is_empty() {
                return Err(FetchFail::Content);
            }
            let mime = mime_of(&body);
            let blob = core_covers::fit_width_jpeg(&body, width, 90).unwrap_or(body);
            return Ok((blob, mime));
        }
        let cfg = state.config();
        let tr = state.cloud.transport(&cfg, PIC_TIMEOUT_SECS).await;
        let headers = vec![("accept".into(), "image/*".into())];
        let resp = tr
            .send(HttpRequest {
                method: "GET".into(),
                url: url.to_string(),
                headers,
                body: Vec::new(),
            })
            .await
            .map_err(|_| FetchFail::Down)?;
        if !resp.ok() || core_covers::is_image(&resp.body).is_empty() {
            return Err(FetchFail::Content); // 404 / 返回 HTML 错误页：这张图的事，不熔断
        }
        // 镜像的 /r/200 与 /r/400 已经缩过；原图档在本地再压一次（只缩不放）
        let mime = mime_of(&resp.body);
        let blob = core_covers::fit_width_jpeg(&resp.body, width, 90).unwrap_or(resp.body);
        Ok((blob, mime))
    }
    pub(super) fn pic_failed(&self, key: &str) -> bool {
        let n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        n.fails.get(key).map(|t| now() < *t).unwrap_or(false)
    }
    pub(super) fn note_fail(&self, key: &str) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        if n.fails.len() >= PIC_FAILS_MAX {
            let t = now();
            n.fails.retain(|_, until| *until > t);
            if n.fails.len() >= PIC_FAILS_MAX {
                if let Some(k) = n
                    .fails
                    .iter()
                    .min_by(|a, b| {
                        a.1.partial_cmp(b.1)
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
                    .map(|(k, _)| k.clone())
                {
                    n.fails.remove(&k);
                }
            }
        }
        n.fails.insert(key.to_string(), now() + PIC_FAIL_SECS);
    }
    pub(super) fn note_ok(&self, key: &str) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        n.fails.remove(key);
    }
    pub(super) fn note_winner(&self, p: Pick) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        n.prefer = p;
        match p {
            Pick::Mirror => n.mirror_down = 0.0,
            Pick::Origin => n.origin_down = 0.0,
            Pick::Unknown => {}
        }
    }
    pub(super) fn note_down(&self, p: Pick) {
        let mut n = self.net.lock().unwrap_or_else(|e| e.into_inner());
        let until = now() + PIC_DOWN_SECS;
        match p {
            Pick::Mirror => n.mirror_down = until,
            Pick::Origin => n.origin_down = until,
            Pick::Unknown => {}
        }
    }
    /// 后台预热：2 条 worker、每部间隔 200ms。
    ///
    /// 以前是单线程 400ms 一部：64 部要 26 秒，第一屏早过了，封面还在后面排队。
    /// 但也不能直接拉到 8 条 —— 那会把真正的首屏请求挤在闸门后面。2 条是折中：
    /// 既比单线程快一倍，又给用户正在看的卡片留出通道。
    pub fn warm(self: &Arc<Self>, state: &Arc<AppState>, series: &[Value]) {
        let items: Vec<(String, String)> = series
            .iter()
            .filter(|s| s.get("online").and_then(Value::as_bool) != Some(true))
            .filter_map(|s| {
                let dir = s
                    .get("dir")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if dir.is_empty() {
                    return None;
                }
                let ep = s
                    .get("eps")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|e| e.get("path"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                Some((dir, ep))
            })
            .collect();
        if items.is_empty() {
            return;
        }
        {
            let mut w = self.warm.lock().unwrap_or_else(|e| e.into_inner());
            if w.busy || now() - w.last < 60.0 {
                return;
            }
            *w = WarmState {
                busy: true,
                done: 0,
                miss: 0,
                t0: now(),
                last: now(),
            };
        }

        let workers = WARM_WORKERS.min(items.len());
        let mut chunks: Vec<Vec<(String, String)>> = (0..workers).map(|_| Vec::new()).collect();
        for (i, item) in items.into_iter().enumerate() {
            chunks[i % workers].push(item);
        }
        let left = Arc::new(AtomicUsize::new(workers));
        for chunk in chunks {
            let me = Arc::clone(self);
            let st = Arc::clone(state);
            let left = Arc::clone(&left);
            tokio::spawn(async move {
                for (dir, ep) in chunk {
                    let got = me.series_cover(&st, &dir, &ep).await;
                    {
                        let mut w = me.warm.lock().unwrap_or_else(|e| e.into_inner());
                        if got.is_some() {
                            w.done += 1;
                        } else {
                            w.miss += 1;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                if left.fetch_sub(1, Ordering::SeqCst) == 1 {
                    me.warm.lock().unwrap_or_else(|e| e.into_inner()).busy = false;
                }
            });
        }
    }
    /// 预热「搜索联想候选池」的缩略图（固定 200px，和下拉里的 `&w=200` 同一份缓存）。
    ///
    /// 为什么是服务端做：下拉是**本地池即时出现**的，图还在原地等网络就露白底；
    /// 但如果让浏览器发几百个 `<img>`，会占满同源 6 条连接，把同一时刻的其它
    /// 接口（列表、探测、播放）全堵住 —— 之前已经踩过一次。
    ///
    /// 口径：
    /// - 4 条并发（`pic` 自己还有 8 条闸门），单张失败记一次 miss 就跳过
    /// - 10 分钟内不重复走；已缓存的图就是一次磁盘读，几百张 < 1 秒
    /// - 缓存按 url + 200 存，和下拉请求同一个 key，命中就是磁盘直出
    pub fn warm_pool(self: &Arc<Self>, state: &Arc<AppState>, covers: Vec<String>) {
        let mut seen = std::collections::HashSet::new();
        let items: Vec<String> = covers
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| {
                (s.starts_with("http://") || s.starts_with("https://"))
                    && seen.insert(s.clone())
            })
            .collect();
        if items.is_empty() {
            return;
        }
        let nowt = now();
        {
            let mut w = self.pool_warm.lock().unwrap_or_else(|e| e.into_inner());
            if w.busy || nowt - w.last < 600.0 {
                return;
            }
            // bad 表跨轮保留：死链别每 10 分钟重试一次；过期条目顺手清掉。
            let mut bad = std::mem::take(&mut w.bad);
            pool_bad_prune(&mut bad, nowt);
            let mut items = items;
            items.retain(|u| !bad.contains_key(u));
            *w = PoolWarmState {
                busy: true,
                done: 0,
                miss: 0,
                total: items.len(),
                t0: nowt,
                last: nowt,
                bad,
            };
            if items.is_empty() {
                w.busy = false;
                return;
            }
            drop(w);
            return self.warm_pool_spawn(state, items);
        }
    }
}

/// 清掉已过期的失败记忆（到期时间不晚于 `nowt` 的条目）。
pub(super) fn pool_bad_prune(bad: &mut HashMap<String, f64>, nowt: f64) {
    bad.retain(|_, until| nowt < *until);
}

/// 写入失败记忆并按到期时间淘汰最旧条目，保证表有界。
pub(super) fn pool_bad_insert(bad: &mut HashMap<String, f64>, url: String, until: f64) {
    bad.insert(url, until);
    if bad.len() <= POOL_BAD_MAX {
        return;
    }
    let mut rows: Vec<(String, f64)> = bad.iter().map(|(k, t)| (k.clone(), *t)).collect();
    rows.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    let drop_n = bad.len() - POOL_BAD_MAX;
    for (k, _) in rows.into_iter().take(drop_n) {
        bad.remove(&k);
    }
}

impl CoverService {
    /// 真正派发预热 worker（`warm_pool` 只负责去重/节流/状态）。
    pub(super) fn warm_pool_spawn(self: &Arc<Self>, state: &Arc<AppState>, items: Vec<String>) {
        let total = items.len();
        let workers = POOL_WARM_WORKERS.min(total);
        let mut chunks: Vec<Vec<String>> = (0..workers).map(|_| Vec::new()).collect();
        for (i, u) in items.into_iter().enumerate() {
            chunks[i % workers].push(u);
        }
        let left = Arc::new(std::sync::atomic::AtomicUsize::new(workers));
        for chunk in chunks {
            let me = Arc::clone(self);
            let st = Arc::clone(state);
            let left = Arc::clone(&left);
            tokio::spawn(async move {
                for url in chunk {
                    /* 盘上已齐的封面直接计数跳过：不读文件、不填热缓存。 */
                    if me.pool_cover_cached(&st, &url) {
                        let mut w = me.pool_warm.lock().unwrap_or_else(|e| e.into_inner());
                        w.done += 1;
                        w.bad.remove(&url);
                        continue;
                    }
                    let got = me.pic(&st, &url, 200, false).await;
                    {
                        let mut w = me.pool_warm.lock().unwrap_or_else(|e| e.into_inner());
                        if got.is_some() {
                            w.done += 1;
                            w.bad.remove(&url);
                        } else {
                            w.miss += 1;
                            pool_bad_insert(&mut w.bad, url, now() + 6.0 * 3600.0);
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(POOL_WARM_GAP_MS)).await;
                }
                if left.fetch_sub(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                    let mut w = me.pool_warm.lock().unwrap_or_else(|e| e.into_inner());
                    w.busy = false;
                    w.last = now();
                    tracing::info!(
                        total = w.total,
                        done = w.done,
                        miss = w.miss,
                        "联想池封面预热完成"
                    );
                }
            });
        }
    }
}

/// 名字里的季数：`第三季` / `Season 3` / `Ⅲ` / `第2部分`；没写 = 0。
///
/// 与现版 `anime_meta._season_no` 同一口径。Bangumi 的条目名三种写法都出现过，
/// 少认一种就会把第三季的搜索判成"没写季"，等于回退到 `list[0]`。
pub(crate) fn season_no(text: &str) -> u32 {
    let t = text.trim();
    if let Some(re) = SEASON_RE.as_ref() {
        if let Some(c) = re.captures(t) {
            if let Some(m) = c.get(1) {
                let v = m.as_str();
                if let Ok(n) = v.parse::<u32>() {
                    return n;
                }
                return cn_digit(v).unwrap_or(0);
            }
        }
    }
    if let Some(re) = SEASON_EN_RE.as_ref() {
        if let Some(c) = re.captures(t) {
            if let Some(n) = c.get(1).and_then(|m| m.as_str().parse::<u32>().ok()) {
                return n;
            }
        }
    }
    for (ch, n) in [
        ('Ⅰ', 1),
        ('Ⅱ', 2),
        ('Ⅲ', 3),
        ('Ⅳ', 4),
        ('Ⅴ', 5),
        ('Ⅵ', 6),
        ('Ⅶ', 7),
        ('Ⅷ', 8),
        ('Ⅸ', 9),
        ('Ⅹ', 10),
    ] {
        if t.contains(ch) {
            return n;
        }
    }
    0
}

pub(super) fn cn_digit(s: &str) -> Option<u32> {
    Some(match s {
        "一" => 1,
        "二" => 2,
        "三" => 3,
        "四" => 4,
        "五" => 5,
        "六" => 6,
        "七" => 7,
        "八" => 8,
        "九" => 9,
        "十" => 10,
        _ => return None,
    })
}

/// 搜索结果里挑季数对得上的那条；`want=0` 或都不匹配 → 第一条（同现版）。
pub(crate) fn pick_by_season<'a>(list: &'a [Value], want: u32) -> Option<&'a Value> {
    let first = list.first()?;
    if want == 0 {
        return Some(first);
    }
    for it in list {
        let cn = it.get("name_cn").and_then(Value::as_str).unwrap_or("");
        let jp = it.get("name").and_then(Value::as_str).unwrap_or("");
        if season_no(&format!("{cn} {jp}")) == want {
            return Some(it);
        }
    }
    Some(first)
}

/// 一个番名的几种叫法：整名 → 罗马数字前的主名 → 去季号 → 分隔符前的主名。
///
/// 两家站的搜索都不是模糊匹配：整名搜不到时换叫法重试是必需的一步。
pub(crate) fn series_variants(name: &str) -> Vec<String> {
    let name = name.trim();
    if name.is_empty() {
        return Vec::new();
    }
    let mut out = vec![name.to_string()];
    let base: String = name
        .chars()
        .take_while(|c| !"ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ".contains(*c))
        .collect();
    push_variant(&mut out, &base);

    let mut s = name.to_string();
    if let Some(re) = SEASON_STRIP_RE.as_ref() {
        s = re.replace_all(&s, " ").to_string();
    }
    if let Some(re) = PAREN_RE.as_ref() {
        s = re.replace_all(&s, " ").to_string();
    }
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    push_variant(&mut out, &s);
    let head = s
        .split(|c| "～~〜:：,，/·".contains(c))
        .next()
        .unwrap_or("");
    push_variant(&mut out, head);
    out.truncate(4);
    out
}

pub(super) fn push_variant(out: &mut Vec<String>, raw: &str) {
    let s = raw.trim_matches(|c: char| " -·:：～~〜".contains(c)).trim();
    if s.chars().count() >= 2 && !out.iter().any(|x| x == s) {
        out.push(s.to_string());
    }
}

