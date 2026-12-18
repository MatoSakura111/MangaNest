use super::*;

/// 本地缓存文件（和 `anime_bgm_series.json` 并列，互不覆盖）。
pub(super) const SCORE_FILE: &str = "anime_scores.json";

/// 有分数的已完结条目：30 天内不再出网。
pub(super) const TTL_OK: f64 = 30.0 * 24.0 * 3600.0;

/// 未完结（连载/未播）条目：12 小时刷新一次，完结后自动转入已完结判定。
pub(super) const TTL_AIRING: f64 = 12.0 * 3600.0;

/// 没查到（0 分 / 没条目）：3 天后重试 —— 新番刚开播时评分可能就是 0。
pub(super) const TTL_ZERO: f64 = 3.0 * 24.0 * 3600.0;

/// 元信息缓存版本：2 起包含 Bangumi 正片集数与完结状态（bgmEps / bgmAired / bgmFinished）。
pub(super) const BGM_META_V: u64 = 2;

/// Bangumi 连不上之后静默两分钟，别让一屏十几部各自等超时。
pub(super) const DOWN_SECS: f64 = 120.0;

/// 两部之间歇一下：出网通道就一条，并发只会每部都超时。
pub(super) const GAP_MS: u64 = 300;

pub(super) fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// 缓存键：只认番名（`name_key` 归一化过）。
///
/// 为什么不带目录：同一部番换库根、改目录名都要能命中；
/// 而 `[bgm-N]` 那种更准的定位已经在解析条目号时用掉了，键本身不必掺路径。
pub(super) fn key_of(name: &str) -> String {
    format!("q:{}", mh_core::anime::name_key(name))
}

#[derive(Clone, Default)]
pub(super) struct Warm {
    pub(super) busy: bool,
    /// 这一轮还要补几部（含正在跑的那一部）
    pub(super) pending: usize,
    pub(super) done: usize,
    pub(super) miss: usize,
}

#[derive(Clone, Default)]
pub(super) struct BgmMeta {
    pub(super) sid: u64,
    pub(super) score: f64,
    pub(super) tags: Vec<Value>,
    pub(super) cover: String,
    pub(super) desc: String,
    pub(super) year: String,
    pub(super) kind: String,
    pub(super) bgm_eps: u32,
    pub(super) bgm_aired: u32,
    pub(super) bgm_finished: bool,
}

pub(super) fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// 从 `YYYY-MM-DD` / `YYYY年M月D日` 等日期文本提取公历天数，失败返回 `None`。
pub(super) fn parse_ymd_days(raw: &str) -> Option<i64> {
    let mut nums = [0i64; 3];
    let mut idx = 0usize;
    let mut cur: i64 = 0;
    let mut in_num = false;
    for b in raw.bytes() {
        if b.is_ascii_digit() {
            cur = cur.saturating_mul(10).saturating_add((b - b'0') as i64);
            in_num = true;
        } else if in_num {
            nums[idx] = cur;
            idx += 1;
            cur = 0;
            in_num = false;
            if idx == 3 {
                break;
            }
        }
    }
    if in_num && idx < 3 {
        nums[idx] = cur;
        idx += 1;
    }
    if idx < 3 {
        return None;
    }
    let (y, m, d) = (nums[0], nums[1] as u32, nums[2] as u32);
    if !(1950..=2100).contains(&y) || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_civil(y, m, d))
}

pub(super) fn extract_broadcast_end(doc: &Value) -> String {
    let Some(list) = doc.get("infobox").and_then(Value::as_array) else {
        return String::new();
    };
    for it in list {
        let key = it.get("key").and_then(Value::as_str).unwrap_or("").trim();
        if !matches!(key, "放送结束" | "完结日期" | "结束") {
            continue;
        }
        if let Some(s) = it.get("value").and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

/// 按 Bangumi `type=0` 正片集列表 + 条目日期评估 `(正片总集数, 已放送正片数, 是否已完结)`。
pub(super) fn eval_bgm_main_status(
    subj_eps: u32,
    premiere: &str,
    platform: &str,
    broadcast_end: &str,
    ep_total: u32,
    ep_dates: &[String],
    today: &str,
) -> (u32, u32, bool) {
    let today_days = parse_ymd_days(today);
    let prem_days = parse_ymd_days(premiere);
    let end_days = parse_ymd_days(broadcast_end);
    let is_movie = platform.contains("剧场") || platform.eq_ignore_ascii_case("movie");
    let mut main_eps = subj_eps.max(ep_total);
    if is_movie && main_eps == 0 {
        main_eps = 1;
    }

    if let (Some(pd), Some(td)) = (prem_days, today_days) {
        if pd > td {
            return (main_eps, 0, false);
        }
    }

    let mut aired_sample = 0u32;
    let mut has_future = false;
    let mut has_undated = false;
    let mut last_air_days: Option<i64> = None;
    for raw in ep_dates {
        match (parse_ymd_days(raw), today_days) {
            (Some(ad), Some(td)) if ad <= td => {
                aired_sample += 1;
                last_air_days = Some(last_air_days.map_or(ad, |prev| prev.max(ad)));
            }
            (Some(_), Some(_)) => has_future = true,
            _ => has_undated = true,
        }
    }
    let prefix = ep_total.saturating_sub(ep_dates.len() as u32);
    let aired = if ep_total > 0 {
        if !has_future && !has_undated {
            ep_total
        } else {
            prefix.saturating_add(aired_sample)
        }
    } else {
        0
    };

    if has_future {
        return (main_eps, aired, false);
    }
    if let (Some(ed), Some(td)) = (end_days, today_days) {
        if ed <= td && main_eps > 0 {
            return (main_eps, aired.max(main_eps), true);
        }
    }
    if is_movie {
        let released = matches!((prem_days, today_days), (Some(pd), Some(td)) if pd <= td)
            || aired >= 1;
        return (main_eps.max(1), if released { aired.max(1) } else { 0 }, released);
    }
    if main_eps == 0 {
        return (0, aired, false);
    }
    let old_archive = matches!((prem_days, today_days), (Some(pd), Some(td))
        if td - pd >= ((main_eps as i64) * 14).max(365));
    if ep_total > 0 {
        if subj_eps > 0 && ep_total < subj_eps {
            return if old_archive {
                (main_eps, main_eps, true)
            } else {
                (main_eps, aired, false)
            };
        }
        if !has_undated {
            if subj_eps > 0 {
                return (main_eps, aired.min(main_eps), true);
            }
            let quiet_done = matches!((last_air_days, today_days), (Some(ld), Some(td)) if td - ld >= 28);
            return (main_eps, aired, quiet_done);
        }
        return if old_archive {
            (main_eps, main_eps, true)
        } else {
            (main_eps, aired, false)
        };
    }
    if old_archive {
        (main_eps, main_eps, true)
    } else {
        (main_eps, 0, false)
    }
}

pub(super) fn trim_chars(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut last_ws = false;
    let mut n = 0usize;
    for ch in s.trim().chars() {
        let c = if ch.is_whitespace() { ' ' } else { ch };
        if c == ' ' && last_ws {
            continue;
        }
        last_ws = c == ' ';
        out.push(c);
        n += 1;
        if n >= max {
            break;
        }
    }
    out.trim().to_string()
}

pub(super) fn fill_str_if_empty(o: &mut Map<String, Value>, key: &str, val: &str) {
    let v = val.trim();
    if v.is_empty() {
        return;
    }
    let cur = o
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if cur.is_empty() {
        o.insert(key.into(), json!(v));
    }
}

pub struct ScoreService {
    /// `None` = 还没读过盘。读一次就常驻（文件很小，只有几百条）。
    pub(super) cache: Mutex<Option<HashMap<String, Value>>>,
    pub(super) warm: Mutex<Warm>,
    pub(super) down_until: Mutex<f64>,
    /// 出网串行化：一屏十几部同时进来也只该一条一条走
    pub(super) net: tokio::sync::Mutex<()>,
}

impl Default for ScoreService {
    fn default() -> Self {
        Self::new()
    }
}

impl ScoreService {
    pub fn new() -> Self {
        Self {
            cache: Mutex::new(None),
            warm: Mutex::new(Warm::default()),
            down_until: Mutex::new(0.0),
            net: tokio::sync::Mutex::new(()),
        }
    }
    /// 前端要的那几个数（`/api/anime/list` 的 `scores` 字段）。
    pub fn state_json(&self) -> Value {
        let w = self.warm.lock().unwrap_or_else(|e| e.into_inner()).clone();
        json!({"busy": w.busy, "pending": w.pending, "done": w.done, "miss": w.miss})
    }
    pub(super) fn file(&self, data_dir: &Path) -> std::path::PathBuf {
        data_dir.join(SCORE_FILE)
    }
    pub(super) fn snapshot(&self, data_dir: &Path) -> HashMap<String, Value> {
        let mut g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            let map = std::fs::read(self.file(data_dir))
                .ok()
                .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
                .and_then(|doc| doc.as_object().cloned())
                .map(|m| m.into_iter().collect())
                .unwrap_or_default();
            *g = Some(map);
        }
        g.clone().unwrap_or_default()
    }
    pub(super) fn remember(&self, data_dir: &Path, key: &str, row: Value) {
        {
            let mut g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            let map = g.get_or_insert_with(HashMap::new);
            map.insert(key.to_string(), row.clone());
        }
        let map = self.snapshot(data_dir);
        let obj: Map<String, Value> = map.into_iter().collect();
        let path = self.file(data_dir);
        let _ = mh_core::atomic::atomic_json(&path, &Value::Object(obj), Some(1));
    }
    /// 本地缓存查番剧简介/年份/类型（纯内存/本地读取，零网络）。
    pub fn cached_meta(&self, data_dir: &Path, name: &str) -> (String, String, String) {
        let name = name.trim();
        if name.is_empty() {
            return (String::new(), String::new(), String::new());
        }
        let map = self.snapshot(data_dir);
        let Some(row) = map.get(&key_of(name)) else {
            return (String::new(), String::new(), String::new());
        };
        let get = |k: &str| {
            row.get(k)
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };
        (get("desc"), get("year"), get("kind"))
    }
    /// 把缓存里的分数写进 `series`。
    ///
    /// **在线看的卡也算在内**：「只在线上看」的番一样有 Bangumi 条目，
    /// 角标是番的元信息，不是"本地文件"的属性（看到的
    /// 「评分标识都没了」里，一半正是这类卡）。
    pub fn attach(&self, data_dir: &Path, series: &mut [Value]) {
        let map = self.snapshot(data_dir);
        if map.is_empty() {
            return;
        }
        for s in series.iter_mut() {
            let name = s.get("name").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let Some(row) = map.get(&key_of(name)) else { continue };
            let score = row.get("score").and_then(Value::as_f64).unwrap_or(0.0);
            let tags = row
                .get("tags")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if let Some(o) = s.as_object_mut() {
                if score > 0.0 {
                    o.insert("score".into(), json!(score));
                }
                /* 标签与分数同一个开关：详情卡左栏直接读，不再单独请求。 */
                if !tags.is_empty() {
                    o.insert("tags".into(), Value::Array(tags));
                }
                for f in ["desc", "year", "kind"] {
                    if let Some(v) = row.get(f).and_then(Value::as_str) {
                        fill_str_if_empty(o, f, v);
                    }
                }
                if let Some(sid) = row.get("sid").and_then(Value::as_u64).filter(|&v| v > 0) {
                    o.insert("bgmSid".into(), json!(sid));
                }
                if let Some(eps) = row.get("bgmEps").and_then(Value::as_u64) {
                    o.insert("bgmEps".into(), json!(eps));
                }
                if let Some(aired) = row.get("bgmAired").and_then(Value::as_u64) {
                    o.insert("bgmAired".into(), json!(aired));
                }
                if let Some(fin) = row.get("bgmFinished").and_then(Value::as_bool) {
                    o.insert("bgmFinished".into(), json!(fin));
                }
            }
        }
    }
    /// 按番名查 Bangumi 条目（搜索页在线看面板用）：标签 + 分数 + 封面。
    ///
    /// 缓存里有就直接回（0 网络）；没有就现查一次并落缓存。查不到也不覆盖旧分数。
    pub async fn subject(&self, state: &Arc<AppState>, name: &str) -> Value {
        let name = name.trim();
        if name.is_empty() {
            return json!({"ok": false, "error": "没给番名"});
        }
        let key = key_of(name);
        let map = self.snapshot(&state.data_dir);
        let cached = map.get(&key).cloned();
        if let Some(row) = cached.as_ref() {
            if row.get("tags").is_some_and(Value::is_array)
                && row.get("bgmMetaV").and_then(Value::as_u64).unwrap_or(0) >= BGM_META_V
            {
                return json!({
                    "ok": true, "sid": row.get("sid"), "score": row.get("score"),
                    "tags": row.get("tags"), "cover": row.get("cover"),
                    "desc": row.get("desc").cloned().unwrap_or_else(|| json!("")),
                    "year": row.get("year").cloned().unwrap_or_else(|| json!("")),
                    "kind": row.get("kind").cloned().unwrap_or_else(|| json!("")),
                    "bgmEps": row.get("bgmEps").cloned().unwrap_or_else(|| json!(0)),
                    "bgmAired": row.get("bgmAired").cloned().unwrap_or_else(|| json!(0)),
                    "bgmFinished": row.get("bgmFinished").cloned().unwrap_or_else(|| json!(false)),
                });
            }
        }
        match self.fetch_one(state, name, "").await {
            Some(m) => {
                let row = json!({
                    "sid": m.sid, "score": m.score, "tags": m.tags, "cover": m.cover,
                    "desc": m.desc, "year": m.year, "kind": m.kind,
                    "bgmEps": m.bgm_eps, "bgmAired": m.bgm_aired, "bgmFinished": m.bgm_finished,
                    "bgmMetaV": BGM_META_V,
                    "at": now(), "name": name,
                });
                self.remember(&state.data_dir, &key, row);
                json!({
                    "ok": true, "sid": m.sid, "score": m.score, "tags": m.tags,
                    "cover": m.cover, "desc": m.desc, "year": m.year, "kind": m.kind,
                    "bgmEps": m.bgm_eps, "bgmAired": m.bgm_aired, "bgmFinished": m.bgm_finished,
                })
            }
            None => match cached {
                Some(row) => json!({
                    "ok": true, "sid": row.get("sid"), "score": row.get("score"),
                    "tags": row.get("tags").cloned().unwrap_or_else(|| json!([])),
                    "cover": row.get("cover"),
                    "desc": row.get("desc").cloned().unwrap_or_else(|| json!("")),
                    "year": row.get("year").cloned().unwrap_or_else(|| json!("")),
                    "kind": row.get("kind").cloned().unwrap_or_else(|| json!("")),
                }),
                None => json!({"ok": false, "error": "Bangumi 没找到这一部"}),
            },
        }
    }
    /// 后台补：缺分 / 过期的一部部查。
    ///
    /// 只在 `/api/anime/list` 里调；内部有 busy 守卫，连续刷列表不会起第二轮。
    pub fn warm(self: &Arc<Self>, state: &Arc<AppState>, series: &[Value]) {
        let map = self.snapshot(&state.data_dir);
        let t = now();
        let mut todo: Vec<(String, String, String)> = Vec::new();
        for s in series {
            let name = s.get("name").and_then(Value::as_str).unwrap_or("").trim();
            if name.is_empty() {
                continue;
            }
            let key = key_of(name);
            let fresh = map.get(&key).map(|row| {
                let at = row.get("at").and_then(Value::as_f64).unwrap_or(0.0);
                let sc = row.get("score").and_then(Value::as_f64).unwrap_or(0.0);
                let has_tags = row.get("tags").is_some_and(Value::is_array);
                let meta_v = row.get("bgmMetaV").and_then(Value::as_u64).unwrap_or(0);
                let finished = row.get("bgmFinished").and_then(Value::as_bool).unwrap_or(false);
                let ttl = if sc <= 0.0 {
                    TTL_ZERO
                } else if finished {
                    TTL_OK
                } else {
                    TTL_AIRING
                };
                has_tags && meta_v >= BGM_META_V && t - at < ttl
            }) == Some(true);
            if fresh {
                continue;
            }
            let dir = s.get("dir").and_then(Value::as_str).unwrap_or("").to_string();
            todo.push((key, name.to_string(), dir));
        }

        {
            let mut w = self.warm.lock().unwrap_or_else(|e| e.into_inner());
            if w.busy {
                /* 已经在跑：只更新"还要补几部"，别起第二轮。 */
                w.pending = todo.len();
                return;
            }
            if todo.is_empty() {
                *w = Warm::default();
                return;
            }
            *w = Warm { busy: true, pending: todo.len(), ..Warm::default() };
        }

        let me = Arc::clone(self);
        let st = Arc::clone(state);
        tokio::spawn(async move {
            for (key, name, dir) in todo {
                let got = me.fetch_one(&st, &name, &dir).await;
                {
                    let mut w = me.warm.lock().unwrap_or_else(|e| e.into_inner());
                    w.pending = w.pending.saturating_sub(1);
                    if got.is_some() {
                        w.done += 1;
                    } else {
                        w.miss += 1;
                    }
                }
                match got {
                    Some(m) => me.remember(
                        &st.data_dir,
                        &key,
                        json!({
                            "sid": m.sid, "score": m.score, "tags": m.tags, "cover": m.cover,
                            "desc": m.desc, "year": m.year, "kind": m.kind,
                            "bgmEps": m.bgm_eps, "bgmAired": m.bgm_aired, "bgmFinished": m.bgm_finished,
                            "bgmMetaV": BGM_META_V,
                            "at": now(), "name": name,
                        }),
                    ),
                    /* 查不到也要落一条：否则每次开列表都重查同一部，断网时等于把列表
                       刷成慢动作。**已有分数/简介要保住** —— 这次可能只是补标签时断网，
                       不能把 8.2 冲成 0。 */
                    None => {
                        let old = map.get(&key);
                        let mut fallback = old
                            .and_then(Value::as_object)
                            .cloned()
                            .unwrap_or_default();
                        fallback.entry("sid".to_string()).or_insert_with(|| json!(0));
                        fallback.entry("score".to_string()).or_insert_with(|| json!(0.0));
                        fallback.entry("tags".to_string()).or_insert_with(|| json!([]));
                        fallback.entry("desc".to_string()).or_insert_with(|| json!(""));
                        fallback.entry("year".to_string()).or_insert_with(|| json!(""));
                        fallback.entry("kind".to_string()).or_insert_with(|| json!(""));
                        fallback.insert("at".into(), json!(now()));
                        fallback.insert("name".into(), json!(name));
                        me.remember(&st.data_dir, &key, Value::Object(fallback))
                    }
                }
                tokio::time::sleep(Duration::from_millis(GAP_MS)).await;
            }
            let mut w = me.warm.lock().unwrap_or_else(|e| e.into_inner());
            w.busy = false;
            w.pending = 0;
        });
    }
}

