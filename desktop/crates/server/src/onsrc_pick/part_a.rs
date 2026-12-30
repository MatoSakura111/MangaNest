use super::*;

pub(super) const PICK_FILE: &str = "onsrc_pick.json";

/// 选源算法版本：改了「怎么选 / 怎么验证」就 +1，旧结论自动作废重跑。
/// 1: 基础选源；2: 按播放健康度排序 + 起播验证 + 魔都源；
/// 3: 尾巴限定词（追忆篇）不再当同一部 + 直链 MP4 可参与选源；
/// 4: 片名末尾裸数字按季度算（边缘行者 2 不再被第一季顶掉）+ 删除魔都源。
/// 5: 裸标题不认总集篇/OAD/编年史等派生作；首页/联想点击带年份。
/// 6: 派生作判定补齐源站 kind=OVA/OAD（标题不写 OVA 的 OAD 也拦）。
/// 7: 裸标题也拒绝标题写「剧场版」的条目，避免 TV 卡落到剧场版。
/// 8: Bangumi subject id 成为选源缓存主键；首个合格后短窗口取最高分。
/// 9: 选源只确定身份，不再替五个源同时拉详情/试播；详情交给打开后的面板。
/// 10: 具名分篇（夺还篇/丧失篇）不互相顶替；只确定身份的缓存行。
/// 11: 死源恢复闭环：缓存行带 badSources、换源成功回写新 source；
///     旧 10 行整体失效，升级后不再被上一版的死源缓存粘住。
pub(super) const PICK_VER: u64 = 11;

/// 新鲜缓存：直接返回，0 网络。
pub(super) const FRESH_SECS: f64 = 6.0 * 3600.0;

/// 过期缓存：先顶后刷；超过这个时间整条丢掉。
pub(super) const STALE_SECS: f64 = 24.0 * 3600.0;

/// 磁盘 pick 缓存条数上限：按 `at` 最旧淘汰，避免 `onsrc_pick.json` 无限增长
/// （更老的过期条目本就由 TTL 判不新鲜，不当作命中）。
pub(super) const PICK_MAX: usize = 200;

/// 自动换源回写（`record_switch_win` 的 auto 记录，或未通过身份校验的记录）的短 TTL：
/// 自动换源曾选错 source/sid 会写缓存 24 小时，后续 `subj:{id}` / `name|year` 命中
/// 直接返回错误条目。缩短到 30 分钟后自动重跑；手动换源/正常高分匹配仍 24h。
pub(super) const SWITCH_WIN_SECS: f64 = 30.0 * 60.0;

/// 死源恢复：客户端排除过的源在这段时间内不再进同一部作品的候选集。
/// 30 分钟不是「永远拉黑」——源站限流通常是短时的，到点自动重新参赛。
pub(super) const BAD_SOURCE_SECS: f64 = 30.0 * 60.0;

/// 低健康判定：至少这么多条体检样本，成功率低于阈值才算「不健康」。
/// 没有样本 / 一两条样本仍走快路径，第一次遇到死源由 P0 自动恢复兜底。
pub(super) const HEALTH_MIN_SAMPLES: u64 = 3;

pub(super) const HEALTH_LOW: f64 = 0.55;

/// 一场比赛的总预算。现在只比搜索，不再让详情/起播验证拖住选源。
pub(super) const PICK_BUDGET: Duration = Duration::from_secs(3);

/// 已知 source+sid 的领先量。
pub(super) const HINT_LEAD: Duration = Duration::from_millis(150);

/// 首个合格结果之后，再等这个窗口收集其它源，按分数取最高而不是先到先得。
/// 满分（100/同年 120）已经到顶时不再等：同一身份没有更高的分可等。
pub(super) const WIN_SETTLE: Duration = Duration::from_millis(350);

/// 其余源按播放健康度错峰起跑：能播的源先出结论，后面的只在需要时才出力。
pub(super) const SITE_STAGGER: Duration = Duration::from_millis(120);

/// 源级熔断：失败后 60 秒不再进候选集。
pub(super) const BREAK_SECS: u64 = 60;

/// 合格阈值（与前端 altScore 的 80 同一口径）。
pub(crate) const THRESHOLD: i32 = 80;

/// 「最终季 / 最终章」不是第 N 季，但也不是第一季：用 99 占位，
/// 让裸番名（进击的巨人）不会把最终季当成第一季顶上来。
pub(super) const FINAL_SEASON: u32 = 99;

/// 卡片预备：单 worker、一次一部、间隔 4 秒（规格 3–5 秒）。
pub(super) const CARD_GAP: Duration = Duration::from_secs(4);

/// 每次打开动画页最多入队的在线卡数。
pub(super) const CARD_LIMIT: usize = 12;

pub(super) fn ms_since(t0: Instant) -> i64 {
    t0.elapsed().as_millis() as i64
}

/// 用户主动打开详情的信号：卡片预备的比赛看到它变化就让路。
pub(super) fn user_watch() -> &'static watch::Sender<u64> {
    static W: OnceLock<watch::Sender<u64>> = OnceLock::new();
    W.get_or_init(|| watch::channel(0).0)
}

pub(super) fn last_user() -> &'static Mutex<Option<Instant>> {
    static M: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(None))
}

pub(super) fn note_user() {
    *lock(last_user()) = Some(Instant::now());
    let tx = user_watch();
    let n = tx.borrow().wrapping_add(1);
    let _ = tx.send(n);
}

/// 用户刚刚动过：后台卡片预备这一轮先不抢源站（下次开页会重新入队）。
pub(super) fn user_recent(d: Duration) -> bool {
    lock(last_user()).is_some_and(|t| t.elapsed() < d)
}

/// 后台比赛的让路分支：没有后台标记就永远 pending（用户那条路不受影响）。
pub(super) async fn wait_cancel(rx: &mut Option<watch::Receiver<u64>>) {
    match rx {
        Some(r) => {
            let _ = r.changed().await;
        }
        None => std::future::pending::<()>().await,
    }
}

pub(super) fn preempted(t0: Instant) -> Value {
    json!({
        "ok": false, "code": "pick_preempted",
        "error": "用户正在打开别的番，后台预备让路", "ms": ms_since(t0)
    })
}

pub(super) struct PickDoc {
    pub(super) path: PathBuf,
    pub(super) doc: Value,
}

pub(super) fn pick_cell() -> &'static Mutex<PickDoc> {
    static C: OnceLock<Mutex<PickDoc>> = OnceLock::new();
    C.get_or_init(|| {
        Mutex::new(PickDoc {
            path: PathBuf::new(),
            doc: json!({"items": {}}),
        })
    })
}

pub(super) fn read_doc(path: &std::path::Path) -> Value {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .filter(|v| v.get("items").is_some_and(Value::is_object))
        .unwrap_or_else(|| json!({"items": {}}))
}

/// 缓存键：有 Bangumi subject id 就用它；没有才退回旧的「番名|年份」。
///
/// subject id 是作品身份，不是源站标题。同一部番被源站叫「刀剑神域2」、
/// 「进击的巨人 第一季」还是别的名字，只要用户是从首页卡/联想点进来，
/// 就会命中同一个键，不会因为换了个入口又去源站赌一次。
pub(super) fn pick_key(q: &str, year: &str, subject: &str) -> String {
    let id = subject.trim();
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) {
        format!("subj:{id}")
    } else {
        format!("{}|{}", name_key(q), year.trim())
    }
}

pub(super) fn row_at(row: &Value) -> f64 {
    row.get("at").and_then(Value::as_f64).unwrap_or(0.0)
}

/// 纯逻辑：丢掉超过 STALE_SECS 的旧结论；仍多于 `max` 条时按 `at` 最旧淘汰到 `max`。
pub(super) fn prune_items(items: &mut Map<String, Value>, now: f64, max: usize) {
    items.retain(|_, v| now - row_at(v) <= STALE_SECS);
    if items.len() > max {
        let mut by_age: Vec<(String, f64)> =
            items.iter().map(|(k, v)| (k.clone(), row_at(v))).collect();
        by_age.sort_by(|a, b| a.1.total_cmp(&b.1));
        let drop_n = items.len() - max;
        for (k, _) in by_age.into_iter().take(drop_n) {
            items.remove(&k);
        }
    }
}

/// 首屏聚合用：只读本地 pick 缓存里「新鲜且可用」的 prepare 结果 JSON（零网络）。
/// 未缓存 / 过期 / 不可用一律返回 None，由前端在线面板自己的 post_prepare 后台去拉。
pub(crate) fn cached_prepare_json(
    state: &AppState,
    q: &str,
    year: &str,
    subject: &str,
) -> Option<Value> {
    let key = pick_key(q, year, subject);
    let row = pick_row(state, &key)?;
    let age = now_secs() - row_at(&row);
    if age > FRESH_SECS {
        return None;
    }
    if !row_usable(state, &row) {
        return None;
    }
    Some(pick_response(state, &row, true, false, 0))
}

pub(super) fn pick_row(state: &AppState, key: &str) -> Option<Value> {
    let path = state.data_dir.join(PICK_FILE);
    let m = pick_cell();
    let mut g = lock(m);
    if g.path != path {
        g.doc = read_doc(&path);
        g.path = path;
    }
    g.doc.get("items")?.get(key).cloned()
}

pub(super) fn pick_write(state: &AppState, key: &str, row: &Value) {
    let path = state.data_dir.join(PICK_FILE);
    let m = pick_cell();
    let mut g = lock(m);
    if g.path != path {
        g.doc = read_doc(&path);
        g.path = path.clone();
    }
    if !g.doc.get("items").is_some_and(Value::is_object) {
        g.doc = json!({"items": {}});
    }
    let now = now_secs();
    if let Some(items) = g.doc.get_mut("items").and_then(Value::as_object_mut) {
        items.insert(key.to_string(), row.clone());
        /* 有界清理：先丢超过 24h 的旧结论，再多于 PICK_MAX 条时按 at 最旧淘汰。 */
        prune_items(items, now, PICK_MAX);
    }
    if let Err(e) = mh_core::atomic::atomic_json(&path, &g.doc, None) {
        tracing::warn!(path = %path.display(), error = %e, "onsrc_pick 写盘失败");
    }
}

pub(super) fn fill_empty_meta(dst: &mut Map<String, Value>, k: &str, v: &str) {
    let val = v.trim();
    if val.is_empty() {
        return;
    }
    let cur = dst.get(k).and_then(Value::as_str).unwrap_or("").trim();
    if cur.is_empty() {
        dst.insert(k.into(), json!(val));
    }
}

/// 详情拉回元数据时顺手回填同 (source, sid) 的 pick 缓存，避免下次首开简介晚一拍。
#[allow(clippy::too_many_arguments)]
pub(crate) fn merge_detail_meta(
    state: &AppState,
    source: &str,
    sid: &str,
    title: &str,
    desc: &str,
    year: &str,
    kind: &str,
    status: &str,
) {
    if desc.trim().is_empty()
        && year.trim().is_empty()
        && kind.trim().is_empty()
        && status.trim().is_empty()
    {
        return;
    }
    let path = state.data_dir.join(PICK_FILE);
    let m = pick_cell();
    let mut g = lock(m);
    if g.path != path {
        g.doc = read_doc(&path);
        g.path = path.clone();
    }
    let mut changed = false;
    let nk = name_key(title);
    if let Some(items) = g.doc.get_mut("items").and_then(Value::as_object_mut) {
        for v in items.values_mut() {
            let matched = (v.get("source").and_then(Value::as_str) == Some(source)
                && v.get("sid").and_then(Value::as_str) == Some(sid))
                || (!nk.is_empty()
                    && name_key(v.get("title").and_then(Value::as_str).unwrap_or("")) == nk);
            if !matched {
                continue;
            }
            if let Some(o) = v.as_object_mut() {
                let before = o.clone();
                fill_empty_meta(o, "desc", desc);
                fill_empty_meta(o, "year", year);
                fill_empty_meta(o, "kind", kind);
                fill_empty_meta(o, "status", status);
                if *o != before {
                    changed = true;
                }
            }
        }
    }
    if changed {
        let _ = mh_core::atomic::atomic_json(&path, &g.doc, None);
    }
}

/// 纯本地缓存读取：把 onsrc_pick.json 里已缓存的简介/年份/类型/状态补进 `/api/anime/list` 卡面（零网络）。
pub(crate) fn attach_cached_meta(state: &AppState, series: &mut [Value]) {
    let path = state.data_dir.join(PICK_FILE);
    let rows: Vec<Value> = {
        let m = pick_cell();
        let mut g = lock(m);
        if g.path != path {
            g.doc = read_doc(&path);
            g.path = path;
        }
        g.doc
            .get("items")
            .and_then(Value::as_object)
            .map(|o| o.values().cloned().collect())
            .unwrap_or_default()
    };
    if rows.is_empty() {
        return;
    }
    let mut by_name: HashMap<String, &Value> = HashMap::new();
    let mut by_src_sid: HashMap<(String, String), &Value> = HashMap::new();
    for r in &rows {
        let has_meta = ["desc", "year", "kind", "status"].iter().any(|k| {
            !r.get(*k).and_then(Value::as_str).unwrap_or("").trim().is_empty()
        });
        if !has_meta {
            continue;
        }
        let src = r.get("source").and_then(Value::as_str).unwrap_or("").trim();
        let sid = r.get("sid").and_then(Value::as_str).unwrap_or("").trim();
        if !src.is_empty() && !sid.is_empty() {
            by_src_sid.entry((src.to_string(), sid.to_string())).or_insert(r);
        }
        let nk = name_key(r.get("title").and_then(Value::as_str).unwrap_or(""));
        if !nk.is_empty() {
            by_name.entry(nk).or_insert(r);
        }
    }
    for s in series.iter_mut() {
        let src = s.get("source").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let sid = s.get("sid").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let nk = name_key(s.get("name").and_then(Value::as_str).unwrap_or(""));
        let hit = if !src.is_empty() && !sid.is_empty() {
            by_src_sid.get(&(src, sid)).copied().or_else(|| by_name.get(&nk).copied())
        } else {
            by_name.get(&nk).copied()
        };
        if let (Some(r), Some(o)) = (hit, s.as_object_mut()) {
            for k in ["desc", "year", "kind", "status"] {
                if let Some(val) = r.get(k).and_then(Value::as_str) {
                    fill_empty_meta(o, k, val);
                }
            }
        }
    }
}

pub(super) fn row_usable(state: &AppState, row: &Value) -> bool {
    let src = row.get("source").and_then(Value::as_str).unwrap_or("");
    let sid = row.get("sid").and_then(Value::as_str).unwrap_or("");
    let has_lines = row
        .get("lines")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    /* PICK_VER 10 起允许「只确定身份」的行：搜索已经选对 source+sid，
    详情由打开后的面板自己取。旧行仍有完整 lines，继续兼容。 */
    let candidate_only = row
        .get("candidateOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    row.get("ver").and_then(Value::as_u64) == Some(PICK_VER)
        && sites::site(src).is_some()
        && source_enabled(state, src)
        && !sid.trim().is_empty()
        && (has_lines || candidate_only)
}

/// 逗号 / 分号 / 空白分隔的源 id；只收注册表里认得的，URL 或说明文字不参与。
pub(super) fn exclude_set(raw: &str) -> HashSet<String> {
    raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .filter(|s| !s.is_empty() && sites::site(s).is_some())
        .map(str::to_string)
        .collect()
}

/// 行里记的「最近坏过的源」：同一部作品 30 分钟内不再回头试它。
pub(super) fn recent_bad_sources(row: &Value) -> HashSet<String> {
    let now = now_secs();
    let mut out = HashSet::new();
    let Some(m) = row.get("badSources").and_then(Value::as_object) else {
        return out;
    };
    for (id, v) in m {
        let ts = v.as_f64().unwrap_or(0.0);
        if now - ts <= BAD_SOURCE_SECS && sites::site(id).is_some() {
            out.insert(id.clone());
        }
    }
    out
}

/// 自动换源赢下的新 source 写回同一部作品的缓存：下一次打开直接用它，
/// 不再回到刚刚死掉的那一家。`got` 是 `/auto` / `/pick` 的成功返回。
pub(crate) fn record_switch_win(
    state: &AppState,
    subject: &str,
    title: &str,
    year: &str,
    got: &Value,
) {
    let src = got
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let sid = got.get("sid").and_then(Value::as_str).unwrap_or("").trim();
    if src.is_empty() || sid.is_empty() || sites::site(src).is_none() {
        return;
    }
    let key = pick_key(title, year, subject);
    let lines = got.get("lines").cloned().unwrap_or_else(|| json!([]));
    let eps = lines.as_array().map(|a| eps_count(a)).unwrap_or(0);
    let now = now_secs();
    let mut row = pick_row(state, &key).unwrap_or_else(|| {
        json!({
            "subject": subject, "title": title, "kind": "", "year": year,
            "status": "", "desc": "", "cover": "", "coverTried": true,
        })
    });
    /* 自动换源赢下的新 source 只是「可播」证据，不是身份证据：带 auto（非 manual）的记录
    只给 30 分钟 TTL，过后自动重跑正常搜索；手动换源/正常高分匹配仍 24h。 */
    let short_ttl = got.get("auto").and_then(Value::as_bool) == Some(true)
        && got.get("manual").and_then(Value::as_bool) != Some(true);
    /* 换源返回若带条目标题/类型，写入前做一次季号/派生词一致性校验：
    错季/OVA 记录也缩短 TTL，避免脏 source/sid 被缓存 24 小时。 */
    let got_title = got.get("title").and_then(Value::as_str).unwrap_or("");
    let got_kind = got.get("kind").and_then(Value::as_str).unwrap_or("");
    let suspect = short_ttl || identity_conflict(title, got_title, got_kind);
    if let Some(o) = row.as_object_mut() {
        o.insert("ver".into(), json!(PICK_VER));
        o.insert("at".into(), json!(now));
        o.insert("source".into(), json!(src));
        o.insert("sid".into(), json!(sid));
        if !subject.trim().is_empty() {
            o.insert("subject".into(), json!(subject));
        }
        if !title.trim().is_empty() {
            o.insert("title".into(), json!(title));
        }
        if !got_title.trim().is_empty() {
            o.insert("title".into(), json!(got_title));
        }
        if !year.trim().is_empty() {
            o.insert("year".into(), json!(year));
        }
        if !got_kind.trim().is_empty() {
            o.insert("kind".into(), json!(got_kind));
        }
        if suspect {
            o.insert("shortTtl".into(), json!(SWITCH_WIN_SECS));
        } else {
            o.remove("shortTtl");
        }
        /* 换源成功拿到的详情已经在手上，直接留给下一次打开用。 */
        o.insert("lines".into(), lines);
        o.insert("eps".into(), json!(eps));
        o.insert("candidateOnly".into(), json!(false));
        o.insert("score".into(), json!(120));
        o.insert("coverTried".into(), json!(true));
        /* 新源是刚刚验证过能起播的：清掉这部作品上的坏源记录。 */
        o.remove("badSources");
    }
    pick_write(state, &key, &row);
}

/// 缓存行的有效 TTL：普通行 24h；带 `shortTtl` 的自动换源/身份存疑行最多 30 分钟。
pub(super) fn row_ttl(row: &Value) -> f64 {
    row.get("shortTtl")
        .and_then(Value::as_f64)
        .map(|v| v.min(STALE_SECS))
        .unwrap_or(STALE_SECS)
}

/// 缓存命中判定：版本/开关/封面都对，而且它的源没有被这一轮排除。
/// `q` 是本次查询名：缓存行带标题时做季号/派生词一致性校验，冲突视为 miss 重搜
/// （用户点的是裸名/第一季，缓存行却是后续季/OVA/总集篇等脏条目）。
pub(super) fn cache_row(
    state: &AppState,
    key: &str,
    exclude: &HashSet<String>,
    q: &str,
) -> Option<Value> {
    let row = pick_row(state, key)?;
    let age = now_secs() - row_at(&row);
    /* 短 TTL 行超过 30 分钟直接当不存在（24h 的坏 source/sid 不再粘住）。 */
    if age > row_ttl(&row) {
        return None;
    }
    if !row_usable(state, &row) {
        return None;
    }
    let src = row.get("source").and_then(Value::as_str).unwrap_or("");
    if exclude.contains(src) {
        return None;
    }
    let title = row.get("title").and_then(Value::as_str).unwrap_or("");
    let kind = row.get("kind").and_then(Value::as_str).unwrap_or("");
    if identity_conflict(q, title, kind) {
        return None;
    }
    Some(row)
}

pub(super) fn pick_response(state: &AppState, row: &Value, cached: bool, stale: bool, ms: i64) -> Value {
    let source = row.get("source").and_then(Value::as_str).unwrap_or("");
    let sid = row.get("sid").and_then(Value::as_str).unwrap_or("");
    let title = row.get("title").and_then(Value::as_str).unwrap_or("");
    let source_health = sites::site(source)
        .map(|s| source_quality(state, s))
        .unwrap_or(Value::Null);
    let mut kind = row.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
    let mut year = row.get("year").and_then(Value::as_str).unwrap_or("").to_string();
    let mut status = row.get("status").and_then(Value::as_str).unwrap_or("").to_string();
    let mut desc = row.get("desc").and_then(Value::as_str).unwrap_or("").to_string();
    if (desc.is_empty() || year.is_empty() || kind.is_empty() || status.is_empty())
        && !source.is_empty()
        && !sid.is_empty()
    {
        if let Some(det) = map_hit(state, source, "details", sid, MAP_TTL_DETAIL) {
            if desc.is_empty() {
                desc = det.get("desc").and_then(Value::as_str).unwrap_or("").to_string();
            }
            if year.is_empty() {
                year = det.get("year").and_then(Value::as_str).unwrap_or("").to_string();
            }
            if kind.is_empty() {
                kind = det.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
            }
            if status.is_empty() {
                status = det.get("status").and_then(Value::as_str).unwrap_or("").to_string();
            }
        }
    }
    if (desc.is_empty() || year.is_empty() || kind.is_empty()) && !title.is_empty() {
        let (bd, by, bk) = state.scores.cached_meta(&state.data_dir, title);
        if desc.is_empty() {
            desc = bd;
        }
        if year.is_empty() {
            year = by;
        }
        if kind.is_empty() {
            kind = bk;
        }
    }
    json!({
        "ok": true,
        "source": row.get("source").cloned().unwrap_or_else(|| json!("")),
        "sid": row.get("sid").cloned().unwrap_or_else(|| json!("")),
        "subject": row.get("subject").cloned().unwrap_or_else(|| json!("")),
        "title": row.get("title").cloned().unwrap_or_else(|| json!("")),
        "kind": kind,
        "year": year,
        "status": status,
        "desc": desc,
        "cover": row.get("cover").cloned().unwrap_or_else(|| json!("")),
        "lines": row.get("lines").cloned().unwrap_or_else(|| json!([])),
        "eps": row.get("eps").cloned().unwrap_or_else(|| json!(0)),
        "score": row.get("score").cloned().unwrap_or_else(|| json!(0)),
        /* sourceHealth 只给前端一个「这一家最近是不是老坏」的参考，
           不参与身份分；低健康时前端可以更早走死源恢复。 */
        "sourceHealth": source_health,
        /* quick=true：后端只选到身份，前端打开面板后自己取详情。 */
        "quick": row.get("candidateOnly").and_then(Value::as_bool).unwrap_or(false),
        "cached": cached,
        "stale": stale,
        "ms": ms,
    })
}

pub(super) fn row_cover_empty(row: &Value) -> bool {
    row.get("cover")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .is_empty()
}

pub(super) fn breakers() -> &'static Mutex<HashMap<&'static str, Instant>> {
    static M: OnceLock<Mutex<HashMap<&'static str, Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn broken(id: &str) -> bool {
    let mut g = lock(breakers());
    let now = Instant::now();
    g.retain(|_, until| *until > now);
    g.get(id).is_some_and(|until| *until > now)
}

pub(super) fn trip(id: &'static str) {
    lock(breakers()).insert(id, Instant::now() + Duration::from_secs(BREAK_SECS));
}

pub(super) fn key_locks() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static M: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn key_lock(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut g = lock(key_locks());
    if g.len() > 64 {
        g.retain(|_, m| Arc::strong_count(m) > 1);
    }
    g.entry(key.to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

pub(super) fn refreshes() -> &'static Mutex<HashSet<String>> {
    static M: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashSet::new()))
}

