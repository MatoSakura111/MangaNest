use super::*;

pub(super) fn title_score(a: &Sig, b: &Sig) -> i32 {
    if a.base.is_empty() || b.base.is_empty() {
        return 0;
    }
    if a.season == b.season && a.part == b.part && a.base == b.base {
        return 100;
    }
    if !(a.season == b.season || (a.season <= 1 && b.season <= 1)) {
        return 0;
    }
    /* 目标没写季号（0=主名/第一季）时，候选明确解析出第 2 季及以上（含最终季 99）
    不能拿「同名 + 副标题」的 0.88 顶上来，也不能压过同名的 season<=1 正片：
    直接 0 分（与 `final_season_is_not_first_season` 同一口径），裸名主卡只认正片。
    查询自带 season>=2 时走上面的同季判定，不受影响。 */
    if a.season == 0 && b.season >= 2 {
        return 0;
    }
    if a.part != b.part {
        return 0;
    }
    /* 同季同 part，但末尾的具名分篇不同 —— 不是同一部。
    例：`Re:Zero 第四季 夺还篇` vs `Re:Zero 第四季 丧失篇`。 */
    if let (Some(pa), Some(pb)) = (named_part_tail(&a.base), named_part_tail(&b.base)) {
        if pa != pb {
            return 0;
        }
    }
    let la = a.base.chars().count();
    let lb = b.base.chars().count();
    if la == 0 || lb == 0 {
        return 0;
    }
    let short = la.min(lb);
    /* 源站标题常是「短名 + 长副标题」：无职转生 → 无职转生Ⅲ到了异世界就拿出真本事。
    纯 Dice 会被副标题把相似度拉到 0.1 以下，这里把「前缀 / 包含」当成强证据，
    但仍然要求季数和部分先对上（上面已经拦过）。

    ⚠ 前缀关系要看**多出来的是哪一段**：尾巴上是限定词（追忆篇 / 星霜篇 /
    无限列车篇）时，两个名字是两部作品 —— 裸名不能顶替，否则「浪客剑心
    追忆篇」会被 TV 正片的 94 集塞满。前缀上的「剧场版」是同一部片的另一种
    写法，交给 `explicit_kind` 判，不在这里拦。 */
    let contain = if short >= 3 {
        if a.base.starts_with(&b.base) || b.base.starts_with(&a.base) {
            let (longer, shorter) = if la > lb {
                (&a.base, &b.base)
            } else {
                (&b.base, &a.base)
            };
            let extra = longer.strip_prefix(shorter.as_str()).unwrap_or("");
            if qualifier_tail(extra) {
                0.0
            } else {
                0.88
            }
        } else if a.base.contains(&b.base) || b.base.contains(&a.base) {
            0.80
        } else {
            0.0
        }
    } else {
        0.0
    };
    let sim = (dice(&a.base, &b.base) * (short as f64 / la.max(lb) as f64)).max(contain);
    if sim < 0.62 {
        return 0;
    }
    40 + (sim * 55.0).round() as i32
}

/// 身份护栏（零额外网络，纯本地字段校验）：hint 快路径 / 缓存命中 / 换源回写共用。
/// 目标查询 `q` 对条目（`title` + `kind`）做季号与派生词一致性检查：
/// - 目标 `season == 0`（裸名/第一季）而条目明确是第 2 季及以上（含最终季）→ 冲突；
/// - 目标没点名派生作/剧场版而条目是派生作（总集篇/OVA/OAD/编外等）→ 冲突；
/// - 目标点名了派生作但类别不同、或目标点名剧场版而条目不是 → 冲突。
/// 条目标题为空（未知）时不拦，正常番保持原有体验。
pub(super) fn identity_conflict(q: &str, title: &str, kind: &str) -> bool {
    if title.trim().is_empty() {
        return false;
    }
    if sig(q).season == 0 && sig(title).season >= 2 {
        return true;
    }
    let qc = derivative_cat(q);
    let tc = derivative_cat(title);
    if qc.is_none() && tc.is_some() {
        return true;
    }
    if qc.is_some() && qc != tc {
        return true;
    }
    if qc.is_none() && !q.contains('篇') && !q.contains('章') {
        let k = kind.to_lowercase();
        if k.contains("ova") || k.contains("oad") {
            return true;
        }
    }
    let qk = explicit_kind(q);
    let tk = explicit_kind(&format!("{title} {kind}"));
    if qk.is_none() && tk == Some(KIND_MOVIE) {
        return true;
    }
    qk.is_some() && tk != qk
}

/// hint 查询侧护栏：查询名本身明确带季号>=2 或派生作/剧场版词时，不信任盲给的 source+sid hint
/// （hint 不拉详情拿不到候选标题，无法证明两者是同一部）。
pub(super) fn hint_query_guarded(q: &str) -> bool {
    sig(q).season >= 2 || derivative_cat(q).is_some() || explicit_kind(q).is_some()
}

pub(super) const KIND_MOVIE: u8 = 1;

pub(super) const KIND_OVA: u8 = 2;

/// 会改变作品身份、且裸标题绝不该顶替的派生标记。
///
/// 2026-12-01 用户截图：首页点「进击的巨人」被打开成「进击的巨人 总集篇
/// 最后的进击」（2 集）。`title_score` 对「主名 + 长尾巴」给 0.88，前缀是
/// 主名就能过 80；总集篇的尾巴不以「篇」结尾，`qualifier_tail` 也没拦住。
/// 这里把「总集篇 / OAD / 编年史 / 外传」这类一票否决：用户没点名要派生作，
/// 就不拿派生作冒充正片。剧场版仍交给 `explicit_kind` 和年份判 ——
/// 「剧场版 辉夜大小姐」这种前缀写法是同一部电影，不能一刀切。
pub(super) fn derivative_cat(text: &str) -> Option<&'static str> {
    let low = text.to_lowercase();
    const MARKS: &[(&str, &str)] = &[
        ("总集篇", "recap"),
        ("總集篇", "recap"),
        ("総集編", "recap"),
        ("总集编", "recap"),
        ("合集", "recap"),
        ("编年史", "recap"),
        ("編年史", "recap"),
        ("外传", "spinoff"),
        ("外伝", "spinoff"),
        ("真人", "live"),
        ("実写", "live"),
        ("舞台", "stage"),
        ("游戏", "game"),
        ("ゲーム", "game"),
        ("ova", "ova"),
        ("oad", "ova"),
        ("特别篇", "special"),
        ("特別篇", "special"),
        ("番外", "special"),
    ];
    MARKS
        .iter()
        .find(|(k, _)| text.contains(*k) || low.contains(*k))
        .map(|(_, cat)| *cat)
}

/// 标题里**明确写着**的类型；没写就当未知（不参与判定）。
pub(super) fn explicit_kind(text: &str) -> Option<u8> {
    let low = text.to_lowercase();
    if ["剧场版", "劇場版", "电影", "映画"]
        .iter()
        .any(|k| text.contains(k))
        || low.contains("movie")
    {
        return Some(KIND_MOVIE);
    }
    if low.contains("ova")
        || low.contains("oad")
        || text.contains("特别篇")
        || text.contains("特別篇")
    {
        return Some(KIND_OVA);
    }
    None
}

pub(crate) fn item_score(q: &str, year: &str, it: &Value) -> i32 {
    let title = it.get("title").and_then(Value::as_str).unwrap_or("");
    if title.trim().is_empty() {
        return 0;
    }
    let mut sc = title_score(&sig(q), &sig(title));
    if sc <= 0 {
        return sc;
    }
    /* 裸标题不许被派生作顶替；用户点名了派生作，也只认同一类。
    `进击的巨人` → `总集篇` / `OAD` 必须 0，`进击的巨人 总集篇` → 同名总集篇才放行。 */
    let qc = derivative_cat(q);
    let tc = derivative_cat(title);
    if qc.is_none() && tc.is_some() {
        return 0;
    }
    if qc.is_some() && qc != tc {
        return 0;
    }
    /* 裸标题也不能被剧场版顶替：首页 TV 卡点进来只有主名，而源站可能把
    「进击的巨人剧场版：觉醒的咆哮」标成可搜索的普通条目，年份又恰好
    与卡片一致（用户截图后续查 2014 就落到它）。用户明确写了「剧场版 /
    电影 / 映画」才放行，交给下面的 explicit_kind 同类判定。 */
    let qk = explicit_kind(q);
    if qk.is_none() && explicit_kind(title) == Some(KIND_MOVIE) {
        return 0;
    }
    /* 源站 kind 也是硬信号：裸标题不能被 kind=OVA/OAD 的条目顶替。
    标题里不一定写 OVA（「进击的巨人 无悔的选择」就没写），只靠标题会漏。
    「追忆篇 / 星霜篇」这类用户点名的分篇本身常是 OVA，不能拦。 */
    if qc.is_none() && !q.contains('篇') && !q.contains('章') {
        let rk = it
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase();
        if rk.contains("ova") || rk.contains("oad") {
            return 0;
        }
    }
    let wy = year.trim();
    let ry = it.get("year").and_then(Value::as_str).unwrap_or("").trim();
    if !wy.is_empty() && !ry.is_empty() {
        if ry == wy {
            sc += 20;
        } else {
            sc -= 30;
        }
    }
    if sc <= 0 {
        return 0;
    }
    /* 剧场版不能被 TV 季顶替：用户点的名字明确写了类型时，结果也必须写同一种。 */
    if let Some(qk) = explicit_kind(q) {
        let kind = it.get("kind").and_then(Value::as_str).unwrap_or("");
        let rt = explicit_kind(&format!("{title} {kind}"));
        if rt != Some(qk) {
            return 0;
        }
    }
    sc
}

#[derive(Clone)]
pub(super) struct CardJob {
    pub(super) name: String,
    pub(super) year: String,
    pub(super) source: String,
    pub(super) sid: String,
}

pub(super) fn queue() -> &'static OnceLock<mpsc::Sender<CardJob>> {
    static Q: OnceLock<mpsc::Sender<CardJob>> = OnceLock::new();
    &Q
}

/// 起卡片预备 worker（进程级、单 worker）。应用启动时调一次。
///
/// 只等队列，不主动全库预热；队列空着就是睡着。
pub fn init(state: Arc<AppState>) {
    let (tx, rx) = mpsc::channel::<CardJob>(64);
    if queue().set(tx).is_err() {
        return;
    }
    tokio::spawn(worker(state, rx));
}

pub(super) fn job_of(rec: &Map<String, Value>) -> Option<CardJob> {
    let name = rec
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if name.is_empty() {
        return None;
    }
    let mut source = rec
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if source.is_empty() {
        let cover = rec.get("cover").and_then(Value::as_str).unwrap_or("");
        source = sites::source_of_cover(cover);
    }
    Some(CardJob {
        name,
        year: rec
            .get("year")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        source,
        sid: rec
            .get("sid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
    })
}

pub(super) fn enqueue(jobs: Vec<CardJob>) {
    let Some(tx) = queue().get() else {
        return;
    };
    for job in jobs {
        let _ = tx.try_send(job);
    }
}

/// `/api/anime/online/keep` 成功后：新加入库的那一张。
pub fn enqueue_keep(rec: &Map<String, Value>) {
    if let Some(job) = job_of(rec) {
        enqueue(vec![job]);
    }
}

/// 打开动画库页：最近使用（keep 时间）的 12 张在线卡入队。
pub fn enqueue_recent(state: &AppState, limit: usize) {
    if !any_source_enabled(state) {
        return;
    }
    let limit = limit.clamp(1, CARD_LIMIT);
    let Ok(raw) = std::fs::read(state.data_dir.join("anime_online.json")) else {
        return;
    };
    let Ok(doc) = serde_json::from_slice::<Value>(&raw) else {
        return;
    };
    let Some(items) = doc.get("items").and_then(Value::as_object) else {
        return;
    };
    let mut rows: Vec<(f64, CardJob)> = items
        .values()
        .filter_map(|v| {
            let rec = v.as_object()?;
            let ts = rec.get("ts").and_then(Value::as_f64).unwrap_or(0.0);
            Some((ts, job_of(rec)?))
        })
        .collect();
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));
    enqueue(rows.into_iter().take(limit).map(|(_, j)| j).collect());
}

pub(super) async fn worker(state: Arc<AppState>, mut rx: mpsc::Receiver<CardJob>) {
    let mut done: HashSet<String> = HashSet::new();
    while let Some(job) = rx.recv().await {
        if user_recent(Duration::from_secs(10)) {
            continue;
        }
        let key = pick_key(&job.name, &job.year, "");
        if !done.insert(key.clone()) {
            continue;
        }
        let fresh = pick_row(&state, &key).is_some_and(|row| {
            now_secs() - row_at(&row) <= FRESH_SECS
                /* 短 TTL（自动换源/身份存疑）行不算新鲜缓存，后台照样重跑搜索。 */
                && row.get("shortTtl").and_then(Value::as_f64).is_none()
                && row_usable(&state, &row)
                && recent_bad_sources(&row).is_empty()
                /* 老缓存没有封面：后台顺手补一次，别等用户打开搜索页才补。 */
                && !(row_cover_empty(&row)
                    && row.get("coverTried").and_then(Value::as_bool) != Some(true))
        });
        /* 已有新鲜缓存直接跳过。 */
        if !fresh {
            let _ = prepare_bg(state.clone(), &job.name, &job.year, &job.source, &job.sid).await;
        }
        sleep(CARD_GAP).await;
    }
}
