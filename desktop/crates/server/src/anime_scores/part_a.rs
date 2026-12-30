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

/// 评分缓存键版本：+1 让历史上被写错的「新格式键」（如 `q:你的名字。|s0|zh`→错误 sid）
/// 自然作废；无版本的旧键 `q:{name_key}` 仍走 `legacy_key_of` 回退，不受本版本号影响。
pub(super) const SCORE_KEY_VER: u64 = 2;

/// 缓存键：优先目录 `[bgm-N]` → `sid:{N}`；否则 `q:{name_key}|s{season}|zh|v{SCORE_KEY_VER}`。
pub(super) fn key_of(name: &str, dir: &str) -> String {
    if let Some(sid) = bgm_sid_of(dir).filter(|&v| v > 0) {
        return format!("sid:{sid}");
    }
    let nk = mh_core::anime::name_key(name);
    format!("q:{nk}|s{}|zh|v{}", season_no_for(name), SCORE_KEY_VER)
}

pub(super) fn legacy_key_of(name: &str) -> String {
    format!("q:{}", mh_core::anime::name_key(name))
}

/// 旧格式（同季 v1 / 无版本）回退行是否可用：正缓存（sid>0 或 score>0）且非 notfound。
fn row_usable_legacy(row: &Value) -> bool {
    let sid = row.get("sid").and_then(Value::as_u64).unwrap_or(0);
    let score = row.get("score").and_then(Value::as_f64).unwrap_or(0.0);
    let notfound = row.get("state").and_then(Value::as_str) == Some("notfound");
    (sid > 0 || score > 0.0) && !notfound
}

/// 行内是否有可信正分（score>0 且 state 非 notfound）。
fn row_positive_score(row: &Value) -> bool {
    row.get("state").and_then(Value::as_str) != Some("notfound")
        && row.get("score").and_then(Value::as_f64).unwrap_or(0.0) > 0.0
}

/// 失败写入（notfound 或 score<=0 占位）不得覆盖已有正分。
fn row_failed_score(row: &Value) -> bool {
    row.get("state").and_then(Value::as_str) == Some("notfound")
        || row.get("score").and_then(Value::as_f64).unwrap_or(0.0) <= 0.0
}

/// 统一缓存行查找：新格式键有正分（score>0 且非 notfound）时优先；
/// 新键缺失或只是 notfound/0 分占位时，若 `allow_legacy` 则回退同季 v1 键
/// `q:{name_key}|s{season}|zh` 与无版本旧键 `q:{name_key}`（原样保留尾部「。」），
/// 取其中正分/正 sid 行（正分优先）。都没有时才返回原新键行（保留原有 notfound 冷却语义）。
/// `attach` 与 `subject` 共用，避免「列表对了、详情被写错」的口径分叉。
pub(super) fn cached_row<'a>(
    map: &'a HashMap<String, Value>,
    name: &str,
    dir: &str,
    allow_legacy: bool,
) -> Option<(String, &'a Value)> {
    let key = key_of(name, dir);
    let primary = map.get(&key);
    if let Some(row) = primary {
        if row_positive_score(row) {
            return Some((key, row));
        }
    }
    if allow_legacy {
        let nk = mh_core::anime::name_key(name);
        let v1_key = format!("q:{nk}|s{}|zh", season_no_for(name));
        let mut sid_only: Option<(String, &'a Value)> = None;
        for ck in [v1_key, legacy_key_of(name)] {
            if let Some(row) = map.get(&ck) {
                if row_usable_legacy(row) {
                    if row_positive_score(row) {
                        return Some((ck, row));
                    }
                    if sid_only.is_none() {
                        sid_only = Some((ck, row));
                    }
                }
            }
        }
        if let Some(hit) = sid_only {
            return Some(hit);
        }
    }
    primary.map(|row| (key, row))
}

pub(super) fn season_no_for(name: &str) -> u32 {
    crate::anime_covers::season_no(name)
}

/// 没查到负缓存：6 小时后重试（避免瞬时搜索抖动把番冻结 3 天无分）。
pub(super) const TTL_NOTFOUND: f64 = 6.0 * 3600.0;

#[derive(Clone)]
pub(super) enum FetchOutcome {
    Found(BgmMeta),
    NotFound,
    NetworkFail,
}

fn bind_row<'a>(doc: &'a Value, key: &str) -> Option<&'a Value> {
    doc.get(key).or_else(|| doc.get("items").and_then(|x| x.get(key)))
}

pub(super) fn bind_entry(data_dir: &Path, keys: &[String]) -> Option<Value> {
    let raw = std::fs::read(data_dir.join("anime_bind.json")).ok()?;
    let doc: Value = serde_json::from_slice(&raw).ok()?;
    keys.iter().find_map(|k| bind_row(&doc, k)).cloned()
}

/// 作品基名键：先剥季词/季号再走 `name_key`，让「某番 第三季」「某番Ⅲ」绑定到同一作品。
pub(super) fn manual_name_key(name: &str) -> String {
    let stripped = mh_core::anime::title::strip_season_words(name);
    mh_core::anime::name_key(&stripped)
}

/// 查找键：基名键优先，同时保留旧版未剥季词的 `name_key` 键兼容读取。
pub(super) fn manual_lookup_keys(name: &str, dir: &str) -> Vec<String> {
    let mut keys = Vec::new();
    for nk in [manual_name_key(name), mh_core::anime::name_key(name)] {
        if nk.is_empty() {
            continue;
        }
        if !keys.contains(&nk) {
            keys.push(nk.clone());
        }
        let prefixed = format!("name:{nk}");
        if !keys.contains(&prefixed) {
            keys.push(prefixed);
        }
    }
    let d = dir.trim();
    if !d.is_empty() {
        let dir_key = d.to_string();
        if !keys.contains(&dir_key) {
            keys.push(dir_key);
        }
        let prefixed = format!("dir:{d}");
        if !keys.contains(&prefixed) {
            keys.push(prefixed);
        }
    }
    keys
}

fn binding_keys(name: &str, dir: &str) -> Vec<String> {
    manual_lookup_keys(name, dir)
}

pub(super) fn manual_binding(data_dir: &Path, name: &str, dir: &str) -> Option<Value> {
    let row = bind_entry(data_dir, &binding_keys(name, dir))?;
    (row.get("source").and_then(Value::as_str) == Some("manual")).then_some(row)
}

pub(super) fn is_manual_locked(data_dir: &Path, name: &str, dir: &str) -> bool {
    manual_binding(data_dir, name, dir).is_some()
}

pub(super) fn manual_sid(data_dir: &Path, name: &str, dir: &str) -> Option<u64> {
    let row = manual_binding(data_dir, name, dir)?;
    row.get("sid").and_then(|v| {
        v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
    }).filter(|&v| v > 0)
}

/// 正缓存 TTL：完结 30 天 / 连载 12 小时 / 0 分 3 天（settled 后受 TTL 约束，不永不过期）。
pub(super) fn row_positive_fresh(row: &Value, t: f64) -> bool {
    let at = row.get("at").and_then(Value::as_f64).unwrap_or(0.0);
    let score = row.get("score").and_then(Value::as_f64).unwrap_or(0.0);
    let has_tags = row.get("tags").is_some_and(Value::is_array);
    let meta_v = row.get("bgmMetaV").and_then(Value::as_u64).unwrap_or(0);
    let finished = row.get("bgmFinished").and_then(Value::as_bool).unwrap_or(false);
    let ttl = if score <= 0.0 { TTL_ZERO } else if finished { TTL_OK } else { TTL_AIRING };
    has_tags && meta_v >= BGM_META_V && at > 0.0 && t - at < ttl
}

pub(super) fn row_notfound_cooling(row: &Value, t: f64) -> bool {
    row.get("state").and_then(Value::as_str) == Some("notfound")
        && row.get("try_at").and_then(Value::as_f64).is_some_and(|at| at > 0.0 && t - at < TTL_NOTFOUND)
}

pub(super) fn row_fresh(row: &Value, t: f64) -> bool {
    row_positive_fresh(row, t) || row_notfound_cooling(row, t)
}

/// 已完结是单调终态，不被未完成/陈旧响应覆盖。
pub(super) fn merge_meta_keep_finished(old: Option<&Value>, mut row: Value) -> Value {
    let old_finished = old.and_then(|o| o.get("bgmFinished")).and_then(Value::as_bool).unwrap_or(false);
    let new_finished = row.get("bgmFinished").and_then(Value::as_bool).unwrap_or(false);
    if old_finished && !new_finished {
        if let Some(o) = row.as_object_mut() {
            o.insert("bgmFinished".into(), json!(true));
            for k in ["bgmEps", "bgmAired"] {
                if let Some(v) = old.and_then(|x| x.get(k)) { o.insert(k.into(), v.clone()); }
            }
        }
    }
    row
}

pub(super) fn notfound_row(old: Option<&Value>, name: &str, t: f64) -> Value {
    let mut row = old.and_then(Value::as_object).cloned().unwrap_or_default();
    row.entry("sid".to_string()).or_insert_with(|| json!(0));
    row.entry("score".to_string()).or_insert_with(|| json!(0.0));
    row.entry("tags".to_string()).or_insert_with(|| json!([]));
    row.entry("desc".to_string()).or_insert_with(|| json!(""));
    row.entry("year".to_string()).or_insert_with(|| json!(""));
    row.entry("kind".to_string()).or_insert_with(|| json!(""));
    row.entry("at".to_string()).or_insert_with(|| json!(t));
    row.insert("state".into(), json!("notfound"));
    row.insert("try_at".into(), json!(t));
    row.insert("name".into(), json!(name));
    row.insert("name_key".into(), json!(mh_core::anime::name_key(name)));
    row.insert("season_no".into(), json!(season_no_for(name)));
    Value::Object(row)
}

pub(super) fn meta_row(m: &BgmMeta, name: &str, t: f64) -> Value {
    json!({
        "sid": m.sid, "score": m.score, "tags": m.tags.clone(), "cover": m.cover.clone(),
        "desc": m.desc.clone(), "year": m.year.clone(), "kind": m.kind.clone(),
        "bgmEps": m.bgm_eps, "bgmAired": m.bgm_aired, "bgmFinished": m.bgm_finished,
        "bgmMetaV": BGM_META_V, "at": t, "name": name,
        "name_key": mh_core::anime::name_key(name), "season_no": season_no_for(name),
    })
}

fn row_has_positive(row: &Value) -> bool {
    row.get("sid").and_then(Value::as_u64).unwrap_or(0) > 0
        || row.get("score").and_then(Value::as_f64).unwrap_or(0.0) > 0.0
        || row.get("desc").and_then(Value::as_str).map(|s| !s.trim().is_empty()).unwrap_or(false)
}

pub(super) fn subject_json_ok(row: &Value) -> Value {
    json!({
        "ok": true, "sid": row.get("sid"), "score": row.get("score"),
        "tags": row.get("tags").cloned().unwrap_or_else(|| json!([])),
        "cover": row.get("cover"),
        "desc": row.get("desc").cloned().unwrap_or_else(|| json!("")),
        "year": row.get("year").cloned().unwrap_or_else(|| json!("")),
        "kind": row.get("kind").cloned().unwrap_or_else(|| json!("")),
        "bgmEps": row.get("bgmEps").cloned().unwrap_or_else(|| json!(0)),
        "bgmAired": row.get("bgmAired").cloned().unwrap_or_else(|| json!(0)),
        "bgmFinished": row.get("bgmFinished").cloned().unwrap_or_else(|| json!(false)),
    })
}

/// 从缓存表重建 `sid → key` 索引（同 sid 多行时后者覆盖；查一份 O(1) 即可，
/// 索引指向的行若过期/被替换，`fresh_row_by_sid` 会回退扫描兜底）。
pub(super) fn rebuild_sid_index(map: &HashMap<String, Value>) -> HashMap<u64, String> {
    let mut idx = HashMap::new();
    for (k, row) in map {
        if let Some(sid) = row.get("sid").and_then(Value::as_u64).filter(|&s| s > 0) {
            idx.insert(sid, k.clone());
        }
    }
    idx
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
    /// O(1) `sid → row key` 索引：`fresh_row_by_sid`/`stale_row_by_sid` 先查它直达，
    /// 不再每次扫全表找 `row.sid==sid`。与 cache 同源，加载/写入时同步维护。
    pub(super) sid_index: Mutex<HashMap<u64, String>>,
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
            sid_index: Mutex::new(HashMap::new()),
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
    /// 三态读盘：成功（含文件不存在→空）返回 Ok；读失败/损坏返回 Err，
    /// 让 snapshot 不缓存空 map（损坏由 atomic 隔离保留字节）。
    fn load_disk(data_dir: &Path) -> Result<HashMap<String, Value>, ()> {
        let (v, issue) = mh_core::atomic::read_json(
            &data_dir.join(SCORE_FILE),
            json!({}),
            |x| x.is_object(),
        );
        if issue.is_some() {
            return Err(());
        }
        Ok(v
            .as_object()
            .map(|m| m.iter().map(|(k, val)| (k.clone(), val.clone())).collect())
            .unwrap_or_default())
    }
    pub(super) fn snapshot(&self, data_dir: &Path) -> HashMap<String, Value> {
        let mut g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = &*g {
            return map.clone();
        }
        match Self::load_disk(data_dir) {
            Ok(map) => {
                *g = Some(map.clone());
                map
            }
            // 读失败/损坏：返回空但**不缓存**，下次仍读真实文件（不把空当永久缓存回写）。
            Err(()) => HashMap::new(),
        }
    }

    /// 确保 cache 已从磁盘加载；加载成功时同步重建 sid 索引。返回是否可用。
    pub(super) fn ensure_loaded(&self, data_dir: &Path) -> bool {
        {
            let g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            if g.is_some() {
                return true;
            }
        }
        let map = match Self::load_disk(data_dir) {
            Ok(m) => m,
            Err(()) => return false,
        };
        let mut g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            let idx = rebuild_sid_index(&map);
            *g = Some(map);
            *self.sid_index.lock().unwrap_or_else(|e| e.into_inner()) = idx;
        }
        true
    }

    /// 热路径按单个 key 读一行（只 clone 单条，不整表 clone）。
    fn get_row(&self, data_dir: &Path, key: &str) -> Option<Value> {
        if !self.ensure_loaded(data_dir) {
            return None;
        }
        let g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        g.as_ref().and_then(|m| m.get(key).cloned())
    }

    /// 按 `(name,dir[,legacy])` 定位缓存行：只 clone 命中的那一行。
    fn lookup_cached_row(
        &self,
        data_dir: &Path,
        name: &str,
        dir: &str,
        allow_legacy: bool,
    ) -> Option<(String, Value)> {
        if !self.ensure_loaded(data_dir) {
            return None;
        }
        let g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let m = g.as_ref()?;
        cached_row(m, name, dir, allow_legacy).map(|(k, row)| (k, row.clone()))
    }

    fn sid_key(&self, sid: u64) -> Option<String> {
        self.sid_index
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&sid)
            .cloned()
    }

    /// 按 Bangumi id 跨 key 找「新鲜正缓存」行：先查 O(1) sid 索引直达 row；
    /// 索引 miss 或该行已不新鲜时回退扫描全表兜底（只 clone 命中行，不整表 clone）。
    pub(super) fn fresh_row_by_sid(&self, data_dir: &Path, sid: u64, t: f64) -> Option<Value> {
        if !self.ensure_loaded(data_dir) {
            return None;
        }
        if let Some(key) = self.sid_key(sid) {
            if let Some(row) = self.get_row(data_dir, &key) {
                if row.get("sid").and_then(Value::as_u64) == Some(sid) && row_positive_fresh(&row, t)
                {
                    return Some(subject_json_ok(&row));
                }
            }
        }
        let g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let m = g.as_ref()?;
        m.values()
            .find(|row| row.get("sid").and_then(Value::as_u64) == Some(sid) && row_positive_fresh(row, t))
            .map(subject_json_ok)
    }

    /// 按 Bangumi id 找任意正缓存行（不要求新鲜）用于抓取失败时回退。
    fn stale_row_by_sid(&self, data_dir: &Path, sid: u64) -> Option<Value> {
        if !self.ensure_loaded(data_dir) {
            return None;
        }
        if let Some(key) = self.sid_key(sid) {
            if let Some(row) = self.get_row(data_dir, &key) {
                if row.get("sid").and_then(Value::as_u64) == Some(sid) && row_has_positive(&row) {
                    return Some(subject_json_ok(&row));
                }
            }
        }
        let g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let m = g.as_ref()?;
        m.values()
            .find(|row| row.get("sid").and_then(Value::as_u64) == Some(sid) && row_has_positive(row))
            .map(subject_json_ok)
    }

    pub(super) fn remember(&self, data_dir: &Path, key: &str, row: Value) {
        // 写盘失败不静默吞掉（remember_with 内 eprintln 留痕），返回值仅供测试/诊断。
        let _ = self.remember_with(data_dir, key, row, |path, doc| {
            mh_core::atomic::atomic_json(path, doc, Some(1))
        });
    }

    /// `remember` 的可测内核：写盘函数注入，写失败留痕、返回 false（未落盘）而不 panic。
    ///
    /// 同一把 cache 锁内完成：插入内存 + 维护 sid 索引 + 序列化 + 原子写盘，避免并发写交错丢 key。
    /// 缓存已含新 key（下次 remember 会连同它再尝试落盘），但返回值/错误痕迹明确标出
    /// 「本次未成功落盘」，绝不当成已落盘。
    pub(super) fn remember_with<W>(
        &self,
        data_dir: &Path,
        key: &str,
        row: Value,
        write: W,
    ) -> bool
    where
        W: FnOnce(&std::path::Path, &Value) -> std::io::Result<()>,
    {
        let mut g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            match Self::load_disk(data_dir) {
                Ok(map) => {
                    *self.sid_index.lock().unwrap_or_else(|e| e.into_inner()) = rebuild_sid_index(&map);
                    *g = Some(map);
                }
                // 读失败：不在锁内写盘（避免用空表覆盖旧值）；本次不落盘，等文件恢复后重读。
                Err(()) => return false,
            }
        }
        let Some(map) = g.as_mut() else { return false };
        // 已有正分记录时拒绝 notfound / 0 分失败结果覆盖（保留正分，等下次成功抓取再更新）。
        if map
            .get(key)
            .is_some_and(|old| row_positive_score(old) && row_failed_score(&row))
        {
            return false;
        }
        let old_sid = map
            .get(key)
            .and_then(|r| r.get("sid").and_then(Value::as_u64))
            .filter(|&s| s > 0);
        let new_sid = row.get("sid").and_then(Value::as_u64).filter(|&s| s > 0);
        map.insert(key.to_string(), row);
        // 维护 sid 索引：写入的这行若换了 sid，删掉旧的指向；新行有 sid 就指向本 key（后写覆盖）。
        {
            let mut idx = self.sid_index.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(os) = old_sid {
                if Some(os) != new_sid && idx.get(&os) == Some(&key.to_string()) {
                    idx.remove(&os);
                }
            }
            if let Some(ns) = new_sid {
                idx.insert(ns, key.to_string());
            }
        }
        let obj: Map<String, Value> = map.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let path = self.file(data_dir);
        let doc = Value::Object(obj);
        match write(&path, &doc) {
            Ok(()) => true,
            Err(e) => {
                // 写盘失败不静默吞掉：留痕；缓存已含新 key，下次 remember 会再尝试落盘。
                eprintln!("anime_scores: 写入失败（{}）：{e}", path.display());
                false
            }
        }
    }
    /// 本地缓存查番剧简介/年份/类型（纯内存/本地读取，零网络）。
    pub fn cached_meta(&self, data_dir: &Path, name: &str) -> (String, String, String) {
        let name = name.trim();
        if name.is_empty() { return (String::new(), String::new(), String::new()); }
        let key = key_of(name, "");
        let row = self
            .get_row(data_dir, &key)
            .or_else(|| self.get_row(data_dir, &legacy_key_of(name)));
        let Some(row) = row else { return (String::new(), String::new(), String::new()); };
        let get = |k: &str| row.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
        (get("desc"), get("year"), get("kind"))
    }
    /// 把缓存里的分数写进 `series`。sid 与目录 `[bgm-N]` 不一致的 q: 行丢弃。
    pub fn attach(&self, data_dir: &Path, series: &mut [Value]) {
        // 锁一次缓存、循环内共享同一引用：每部番只做单 key 命中，不整表 clone。
        if !self.ensure_loaded(data_dir) {
            return;
        }
        let g = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        let Some(map) = g.as_ref() else { return };
        if map.is_empty() { return; }
        for s in series.iter_mut() {
            let name = s.get("name").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() { continue; }
            let dir = s.get("dir").and_then(Value::as_str).unwrap_or("");
            let expected_sid = bgm_sid_of(dir).filter(|&v| v > 0);
            let allow_legacy = expected_sid.is_none() && season_no_for(name) == 0;
            let Some((_, row)) = cached_row(map, name, dir, allow_legacy) else { continue };
            if let Some(exp) = expected_sid {
                if row.get("sid").and_then(Value::as_u64).unwrap_or(0) != exp { continue; }
            }
            let row_season = row.get("season_no").and_then(Value::as_u64).unwrap_or(0) as u32;
            if row_season > 0 && row_season != season_no_for(name) { continue; }
            let score = row.get("score").and_then(Value::as_f64).unwrap_or(0.0);
            let tags = row.get("tags").and_then(Value::as_array).cloned().unwrap_or_default();
            if let Some(o) = s.as_object_mut() {
                if score > 0.0 { o.insert("score".into(), json!(score)); }
                if !tags.is_empty() { o.insert("tags".into(), Value::Array(tags)); }
                for f in ["desc", "year", "kind"] {
                    if let Some(v) = row.get(f).and_then(Value::as_str) { fill_str_if_empty(o, f, v); }
                }
                if let Some(sid) = row.get("sid").and_then(Value::as_u64).filter(|&v| v > 0) {
                    o.insert("bgmSid".into(), json!(sid));
                }
                if let Some(eps) = row.get("bgmEps").and_then(Value::as_u64) { o.insert("bgmEps".into(), json!(eps)); }
                if let Some(aired) = row.get("bgmAired").and_then(Value::as_u64) { o.insert("bgmAired".into(), json!(aired)); }
                if let Some(fin) = row.get("bgmFinished").and_then(Value::as_bool) {
                    let already = o.get("bgmFinished").and_then(Value::as_bool).unwrap_or(false);
                    o.insert("bgmFinished".into(), json!(already || fin));
                }
            }
        }
    }
    /// 按番名或 Bangumi id 查条目：与 warm 共用 TTL；过期重取失败才回退旧值。
    pub async fn subject(&self, state: &Arc<AppState>, name: &str, sid: Option<u64>) -> Value {
        let name = name.trim();
        if let Some(sid) = sid.filter(|&s| s > 0) {
            return self.subject_by_sid(state, name, sid).await;
        }
        if name.is_empty() { return json!({"ok": false, "error": "没给番名"}); }
        let t = now();
        let key = key_of(name, "");
        let locked = is_manual_locked(&state.data_dir, name, "");
        let allow_legacy = !locked && season_no_for(name) == 0;
        let hit = self.lookup_cached_row(&state.data_dir, name, "", allow_legacy);
        // 命中「无版本旧键」（如 `q:你的名字。`）且是正缓存：直接复用其正确 sid/分数，
        // 既不盲目重新搜索（那会把错误条目写回新键），也不再往下走网络。
        if let Some((hit_key, row)) = hit.as_ref() {
            if hit_key != &key && row_has_positive(row) {
                return subject_json_ok(row);
            }
        }
        let cached = hit.as_ref().map(|(_, row)| row.clone());
        if let Some(row) = cached.as_ref() {
            if row_positive_fresh(row, t) && row.get("tags").is_some_and(Value::is_array)
                && row.get("bgmMetaV").and_then(Value::as_u64).unwrap_or(0) >= BGM_META_V
            {
                return subject_json_ok(row);
            }
            if row_notfound_cooling(row, t) {
                return if row_has_positive(row) { subject_json_ok(row) }
                else { json!({"ok": false, "error": "Bangumi 没找到这一部"}) };
            }
        }
        match self.fetch_one(state, name, "").await {
            FetchOutcome::Found(m) => {
                let row = merge_meta_keep_finished(cached.as_ref(), meta_row(&m, name, t));
                if !locked { self.remember(&state.data_dir, &key, row); }
                json!({
                    "ok": true, "sid": m.sid, "score": m.score, "tags": m.tags,
                    "cover": m.cover, "desc": m.desc, "year": m.year, "kind": m.kind,
                    "bgmEps": m.bgm_eps, "bgmAired": m.bgm_aired, "bgmFinished": m.bgm_finished,
                })
            }
            FetchOutcome::NotFound => {
                if !locked {
                    let row = notfound_row(cached.as_ref(), name, t);
                    self.remember(&state.data_dir, &key, row);
                }
                match cached.as_ref().filter(|r| row_has_positive(r)) {
                    Some(row) => subject_json_ok(row),
                    None => json!({"ok": false, "error": "Bangumi 没找到这一部"}),
                }
            }
            FetchOutcome::NetworkFail => match cached.as_ref().filter(|r| row_has_positive(r)) {
                Some(row) => subject_json_ok(row),
                None => json!({"ok": false, "error": "Bangumi 没找到这一部"}),
            },
        }
    }

    /// 按 Bangumi id 查详情：先跨 key 找已缓存的新鲜行（同番可能以 `q:名字` 存过），
    /// 未命中才按 id 直接抓 `/v0/subjects/{sid}`；抓回的行以 `sid:{N}` 键落盘可被再次命中。
    pub(super) async fn subject_by_sid(&self, state: &Arc<AppState>, name: &str, sid: u64) -> Value {
        let t = now();
        if let Some(v) = self.fresh_row_by_sid(&state.data_dir, sid, t) {
            return v;
        }
        let skey = format!("sid:{sid}");
        match self.fetch_by_sid(state, sid).await {
            FetchOutcome::Found(m) => {
                let old = self.get_row(&state.data_dir, &skey);
                let row = merge_meta_keep_finished(old.as_ref(), meta_row(&m, name, t));
                let out = subject_json_ok(&row);
                self.remember(&state.data_dir, &skey, row);
                out
            }
            FetchOutcome::NotFound | FetchOutcome::NetworkFail => {
                match self.stale_row_by_sid(&state.data_dir, sid) {
                    Some(v) => v,
                    None => json!({"ok": false, "error": "Bangumi 没找到这一部"}),
                }
            }
        }
    }
    /// 后台补：手填保护区跳过；notfound 3 天负缓存 vs network_fail 短冷却。
    pub fn warm(self: &Arc<Self>, state: &Arc<AppState>, series: &[Value]) {
        let t = now();
        let mut todo: Vec<(String, String, String)> = Vec::new();
        for s in series {
            let name = s.get("name").and_then(Value::as_str).unwrap_or("").trim();
            if name.is_empty() { continue; }
            let dir = s.get("dir").and_then(Value::as_str).unwrap_or("").to_string();
            if is_manual_locked(&state.data_dir, name, &dir) { continue; }
            let key = key_of(name, &dir);
            let fresh = self
                .get_row(&state.data_dir, &key)
                .map(|row| row_fresh(&row, t))
                .unwrap_or(false);
            if fresh { continue; }
            todo.push((key, name.to_string(), dir));
        }
        {
            let mut w = self.warm.lock().unwrap_or_else(|e| e.into_inner());
            if w.busy { w.pending = todo.len(); return; }
            if todo.is_empty() { *w = Warm::default(); return; }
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
                    if matches!(&got, FetchOutcome::Found(_)) { w.done += 1; } else { w.miss += 1; }
                }
                if !is_manual_locked(&st.data_dir, &name, &dir) {
                    let old = me.get_row(&st.data_dir, &key);
                    match got {
                        FetchOutcome::Found(m) => {
                            let row = merge_meta_keep_finished(old.as_ref(), meta_row(&m, &name, now()));
                            me.remember(&st.data_dir, &key, row);
                        }
                        FetchOutcome::NotFound => {
                            let row = notfound_row(old.as_ref(), &name, now());
                            me.remember(&st.data_dir, &key, row);
                        }
                        FetchOutcome::NetworkFail => {}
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier};

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mh-scores-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// DS-08：并发 remember 写不同 key，磁盘含所有新 key 及旧 key。
    #[test]
    fn remember_concurrent_keeps_all_keys() {
        let d = tmp("concurrent");
        let svc = Arc::new(ScoreService::new());
        svc.remember(&d, "q:old", json!({"score": 1.0}));
        let n = 8usize;
        let barrier = Arc::new(Barrier::new(n));
        let mut hs = Vec::new();
        for i in 0..n {
            let svc = Arc::clone(&svc);
            let d = d.clone();
            let b = Arc::clone(&barrier);
            hs.push(std::thread::spawn(move || {
                b.wait();
                for _ in 0..5 {
                    svc.remember(&d, &format!("q:k{i}"), json!({"score": i as f64}));
                }
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
        let raw: Value =
            serde_json::from_slice(&std::fs::read(d.join(SCORE_FILE)).unwrap()).unwrap();
        let obj = raw.as_object().unwrap();
        assert!(obj.contains_key("q:old"), "旧 key 应保留");
        for i in 0..n {
            assert!(obj.contains_key(&format!("q:k{i}")), "缺 key {i}");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    /// DS-08：读失败/坏文件不缓存空 map，恢复后可重读到数据。
    #[test]
    fn snapshot_read_fail_does_not_cache_empty() {
        let d = tmp("fail");
        let svc = ScoreService::new();
        // 先放坏文件（读失败）
        std::fs::write(d.join(SCORE_FILE), b"{bad json").unwrap();
        let empty = svc.snapshot(&d);
        assert!(empty.is_empty(), "坏文件应返回空");
        // 未缓存空：恢复好文件后应能重读到数据
        let good = serde_json::to_vec(&json!({"q:a": {"score": 8.0}})).unwrap();
        std::fs::write(d.join(SCORE_FILE), good).unwrap();
        let again = svc.snapshot(&d);
        assert!(again.contains_key("q:a"), "读失败不应缓存空 map，恢复后应重读");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// WB2 阻断项：写盘失败不静默吞掉——注入写失败闭包，断言不 panic、返回 false（未落盘）、
    /// 且不伪造落盘文件（缓存里的新 key 不被误当已落盘）。
    #[test]
    fn remember_write_failure_is_not_silently_swallowed() {
        let d = tmp("writefail");
        let svc = ScoreService::new();
        // 注入始终失败的写闭包（确定性，不依赖真实权限/磁盘故障/墙钟）
        let ok = svc.remember_with(&d, "q:x", json!({"score": 5.0}), |_p, _v| {
            Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "injected write failure",
            ))
        });
        assert!(!ok, "写失败必须返回 false，不能当成功");
        // 不 panic，且未伪造落盘文件（未被误当已落盘）
        assert!(
            !d.join(SCORE_FILE).exists(),
            "写失败不应伪造落盘文件"
        );
        // 后续正常写入仍可用
        let ok2 = svc.remember_with(&d, "q:y", json!({"score": 6.0}), |p, v| {
            mh_core::atomic::atomic_json(p, v, Some(1))
        });
        assert!(ok2, "正常写盘应返回 true");
        let raw: Value =
            serde_json::from_slice(&std::fs::read(d.join(SCORE_FILE)).unwrap()).unwrap();
        assert!(raw.get("q:y").is_some(), "正常写入应落盘");
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn key_of_separates_seasons_and_prefers_bgm_dir_sid() {
        assert_ne!(key_of("某番 第一季", ""), key_of("某番 第三季", ""));
        assert_ne!(key_of("某番 第六季", ""), key_of("某番", ""));
        assert_eq!(key_of("某番", "D:/x/某番 [bgm-123]"), "sid:123");
    }

    #[test]
    fn ttl_follows_finished_state_and_settled_is_not_permanent() {
        let airing = json!({"score": 8.0, "tags": [], "bgmMetaV": BGM_META_V, "at": 100.0, "bgmFinished": false});
        assert!(row_positive_fresh(&airing, 100.0 + TTL_AIRING - 1.0));
        assert!(!row_positive_fresh(&airing, 100.0 + TTL_AIRING));
        let done = json!({"score": 8.0, "tags": [], "bgmMetaV": BGM_META_V, "at": 100.0, "bgmFinished": true});
        assert!(row_positive_fresh(&done, 100.0 + TTL_OK - 1.0));
        assert!(!row_positive_fresh(&done, 100.0 + TTL_OK), "完结态 30 天后仍应刷新");
    }

    #[test]
    fn finished_is_monotonic_and_notfound_cools_down() {
        let old = json!({"bgmFinished": true, "bgmEps": 12, "bgmAired": 12});
        let merged = merge_meta_keep_finished(Some(&old), json!({"bgmFinished": false, "bgmEps": 0}));
        assert_eq!(merged.get("bgmFinished").and_then(Value::as_bool), Some(true));
        assert_eq!(merged.get("bgmEps").and_then(Value::as_u64), Some(12));
        let nf = notfound_row(Some(&old), "某番 第六季", 100.0);
        assert_eq!(TTL_NOTFOUND, 6.0 * 3600.0, "notfound 负缓存应为 6 小时");
        assert!(row_fresh(&nf, 100.0 + TTL_NOTFOUND - 1.0));
        assert!(!row_fresh(&nf, 100.0 + TTL_NOTFOUND));
    }

    #[test]
    fn manual_binding_locks_auto_and_returns_sid() {
        let d = tmp("manual-bind");
        std::fs::write(d.join("anime_bind.json"),
            "{\"某番\":{\"sid\":42,\"source\":\"manual\",\"at\":1}}".as_bytes()).unwrap();
        assert_eq!(manual_sid(&d, "某番", ""), Some(42));
        assert!(is_manual_locked(&d, "某番 第三季", ""));
        assert_eq!(manual_sid(&d, "别的番", ""), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 只有旧格式键 `q:你的名字。` 时，新查找逻辑必须回退取到正确 sid=160209（不重搜、不写错）。
    #[test]
    fn cached_row_falls_back_to_legacy_key() {
        let mut map: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        map.insert("q:你的名字。".to_string(), json!({"sid": 160209, "score": 8.1}));
        let hit = cached_row(&map, "你的名字。", "", true).expect("应回退旧键");
        assert_eq!(hit.1.get("sid").and_then(Value::as_u64), Some(160209));
        assert_eq!(hit.0, "q:你的名字。");
        // 版本化新键 != 旧错误新键（`q:你的名字。|s0|zh` 会被自然作废）
        let k = key_of("你的名字。", "");
        assert_ne!(k, "q:你的名字。|s0|zh");
        assert!(k.ends_with(&format!("|v{SCORE_KEY_VER}")), "{k}");
        // 不允许回退时（如带季号）不命中
        assert!(cached_row(&map, "你的名字。", "", false).is_none());
    }

    /// name_key 保留尾部「。」，旧键 `q:你的名字。` 才能被回退命中。
    #[test]
    fn name_key_keeps_tail_punctuation_for_legacy_key() {
        assert_eq!(mh_core::anime::name_key("你的名字。"), "你的名字。");
        assert_eq!(legacy_key_of("你的名字。"), "q:你的名字。");
    }

    /// sid→key 索引：写入 q: 行带 sid 后可按 sid O(1) 查到；写 sid: 键更新后索引指向最新；不同 sid 互不串。
    #[test]
    fn sid_index_locates_rows_and_stays_consistent() {
        let d = tmp("sididx");
        let svc = ScoreService::new();
        let row_of = |sid: u64, score: f64| {
            json!({"sid": sid, "score": score, "tags": [], "bgmMetaV": BGM_META_V, "at": now()})
        };
        svc.remember(&d, "q:某番", row_of(100, 8.0));
        assert!(svc.fresh_row_by_sid(&d, 100, now()).is_some(), "写入 q: 行后按 sid 应能查到");
        // 写入 sid:100 更新后，索引应指向最新的这个键，按 sid 取到更新后的分
        svc.remember(&d, "sid:100", row_of(100, 9.5));
        assert_eq!(svc.sid_key(100).as_deref(), Some("sid:100"), "索引应指向最新写入的键");
        assert_eq!(
            svc.fresh_row_by_sid(&d, 100, now()).unwrap()["score"],
            json!(9.5),
            "按 sid 应取到更新后的行"
        );
        // 不同 sid 互不串
        svc.remember(&d, "q:别的", row_of(200, 7.0));
        assert_eq!(svc.fresh_row_by_sid(&d, 200, now()).unwrap()["sid"], json!(200));
        assert_eq!(svc.fresh_row_by_sid(&d, 100, now()).unwrap()["sid"], json!(100));
        assert!(svc.fresh_row_by_sid(&d, 999, now()).is_none());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Bug-2：新键是 notfound/0 分占位时，必须回退同季 v1 键或无版本旧键里的正分。
    #[test]
    fn cached_row_falls_back_to_positive_v1_or_legacy_over_notfound_new_key() {
        let name = "败犬女主太多了！";
        let new_key = key_of(name, "");
        let v1_key = format!(
            "q:{}|s{}|zh",
            mh_core::anime::name_key(name),
            season_no_for(name)
        );
        let mut map: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        map.insert(new_key.clone(), json!({"state":"notfound","score":0.0,"sid":0}));
        map.insert(v1_key.clone(), json!({"sid":464376,"score":8.2}));
        let hit = cached_row(&map, name, "", true).expect("应回退 v1 正分");
        assert_eq!(hit.0, v1_key);
        assert_eq!(hit.1.get("score").and_then(Value::as_f64), Some(8.2));

        let mut map2: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        map2.insert(new_key.clone(), json!({"state":"notfound","score":0.0,"sid":0}));
        map2.insert(legacy_key_of(name), json!({"sid":464376,"score":8.0}));
        let hit = cached_row(&map2, name, "", true).expect("应回退旧键正分");
        assert_eq!(hit.0, legacy_key_of(name));
        assert_eq!(hit.1.get("score").and_then(Value::as_f64), Some(8.0));
        let blocked = cached_row(&map2, name, "", false).expect("禁止回退时仍返回新键占位行");
        assert_eq!(blocked.0, new_key);
    }

    /// 新键已有正分时优先用新键，不被旧键更高分干扰。
    #[test]
    fn cached_row_prefers_new_key_positive_over_legacy() {
        let name = "败犬女主太多了！";
        let new_key = key_of(name, "");
        let mut map: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
        map.insert(new_key.clone(), json!({"sid": 1, "score": 8.0}));
        map.insert(legacy_key_of(name), json!({"sid": 464376, "score": 9.9}));
        let hit = cached_row(&map, name, "", true).unwrap();
        assert_eq!(hit.0, new_key);
        assert_eq!(hit.1.get("score").and_then(Value::as_f64), Some(8.0));
    }

    /// attach 端到端：新键 notfound 遮蔽时仍能从旧键正分挂上 score/bgmSid。
    #[test]
    fn attach_reads_legacy_positive_when_new_key_is_notfound() {
        let d = tmp("attach-notfound-fallback");
        let name = "败犬女主太多了";
        let mut m = serde_json::Map::new();
        m.insert(
            key_of(name, ""),
            json!({"state":"notfound","score":0.0,"sid":0}),
        );
        m.insert(
            legacy_key_of(name),
            json!({"sid":464376,"score":8.0,"tags":["恋爱"]}),
        );
        std::fs::write(d.join(SCORE_FILE), serde_json::to_vec(&Value::Object(m)).unwrap())
            .unwrap();
        let svc = ScoreService::new();
        let mut series = vec![json!({"name": name, "dir": ""})];
        svc.attach(&d, &mut series);
        assert_eq!(series[0].get("score").and_then(Value::as_f64), Some(8.0));
        assert_eq!(series[0].get("bgmSid").and_then(Value::as_u64), Some(464376));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 目标键已有正分时，notfound / 0 分写入被拒绝，正分保留；正分仍可正常更新。
    #[test]
    fn remember_rejects_notfound_or_zero_overwrite_of_positive() {
        let d = tmp("guard-positive");
        let svc = ScoreService::new();
        let k = key_of("败犬女主太多了", "");
        svc.remember(
            &d,
            &k,
            json!({"sid":464376,"score":8.0,"tags":[],"bgmMetaV":BGM_META_V,"at":1.0}),
        );
        let ok_nf = svc.remember_with(
            &d,
            &k,
            notfound_row(None, "败犬女主太多了", 100.0),
            |p, v| mh_core::atomic::atomic_json(p, v, Some(1)),
        );
        assert!(!ok_nf, "notfound 不得覆盖已有正分");
        let zero_meta = BgmMeta {
            sid: 464376,
            score: 0.0,
            ..Default::default()
        };
        let ok_zero = svc.remember_with(
            &d,
            &k,
            meta_row(&zero_meta, "败犬女主太多了", 200.0),
            |p, v| mh_core::atomic::atomic_json(p, v, Some(1)),
        );
        assert!(!ok_zero, "0 分不得覆盖已有正分");
        let row = svc.snapshot(&d).remove(&k).unwrap();
        assert_eq!(row.get("score").and_then(Value::as_f64), Some(8.0));
        assert_ne!(row.get("state").and_then(Value::as_str), Some("notfound"));
        let ok_new = svc.remember_with(&d, &k, json!({"sid":464376,"score":8.5}), |p, v| {
            mh_core::atomic::atomic_json(p, v, Some(1))
        });
        assert!(ok_new);
        assert_eq!(
            svc.snapshot(&d).get(&k).and_then(|r| r.get("score")).and_then(Value::as_f64),
            Some(8.5)
        );
        let _ = std::fs::remove_dir_all(&d);
    }
}

