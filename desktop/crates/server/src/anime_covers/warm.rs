use super::*;

impl CoverService {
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
