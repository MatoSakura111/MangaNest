use super::*;

/// 比赛没赢家。排除过源的一轮必须回 `no_match`：前端据此停止自动重试，
/// 而不是把同一家死源再端上来。
pub(super) fn no_winner(exclude: &HashSet<String>, timed_out: bool, tried: Vec<Value>, t0: Instant) -> Value {
    if !exclude.is_empty() {
        return fail("no_match", "没有别的在线源，可以走资源下载", tried, t0);
    }
    if timed_out {
        fail(
            "pick_timeout",
            &format!("没找到对得上的源（试了 {} 家）", tried.len()),
            tried,
            t0,
        )
    } else {
        fail("no_match", "没找到对得上的源，换一部或重试", tried, t0)
    }
}

/// 这一轮排除的源全部失败：把「刚死过」记到当前缓存行上，30 分钟内不再回头。
/// 成功路径由 `finish_win` 写新行（新行没有 badSources），这里只在无赢家时落笔。
pub(super) fn mark_pick_bad(state: &AppState, key: &str, exclude: &HashSet<String>) {
    if exclude.is_empty() {
        return;
    }
    let Some(mut row) = pick_row(state, key) else {
        return;
    };
    let src = row.get("source").and_then(Value::as_str).unwrap_or("");
    if !exclude.contains(src) {
        return;
    }
    let now = now_secs();
    let mut bad = recent_bad_sources(&row);
    for id in exclude {
        bad.insert(id.clone());
    }
    let mut m = Map::new();
    for id in bad {
        m.insert(id, json!(now));
    }
    if let Some(o) = row.as_object_mut() {
        o.insert("badSources".into(), Value::Object(m));
    }
    pick_write(state, key, &row);
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn race(
    state: Arc<AppState>,
    key: &str,
    q: &str,
    year: &str,
    subject: &str,
    jp: &str,
    hint_source: &str,
    hint_sid: &str,
    hint_cover: &str,
    exclude: &HashSet<String>,
    t0: Instant,
    mut cancel: Option<watch::Receiver<u64>>,
) -> Value {
    let remain = PICK_BUDGET.saturating_sub(t0.elapsed());
    let deadline = tokio::time::Instant::now() + remain;
    let hint = hint_site(&state, hint_source, hint_sid)
        .filter(|site| !exclude.contains(site.id))
        .filter(|site| hint_trusted(&state, site))
        /* 查询名明确带季号>=2 / 派生作 / 剧场版时，盲给的 source+sid 不可信：
        不走 hint 快路径（避免 150ms 内直接 finish_win 播错），落入正常搜索 race，
        且该源仍照常参与搜索。 */
        .filter(|_| !hint_query_guarded(q));
    let mut set: JoinSet<Result<Winner, Value>> = JoinSet::new();
    let mut tried: Vec<Value> = Vec::new();

    let mut hint_failed = false;
    if let Some(site) = hint {
        let sid = hint_sid.trim().to_string();
        let cov = hint_cover.trim().to_string();
        let qq = q.to_string();
        set.spawn(async move { try_hint(site, &sid, &cov, &qq).await });
        /* 已知源领先 150ms：这 150ms 内合格就直接收工，其余源根本不发搜索。 */
        let early = tokio::select! {
            res = set.join_next() => Some(res),
            _ = sleep(HINT_LEAD) => None,
            _ = wait_cancel(&mut cancel) => {
                set.abort_all();
                return preempted(t0);
            }
        };
        match early {
            Some(Some(Ok(Ok(w)))) => {
                set.abort_all();
                return finish_win(&state, key, subject, w, t0);
            }
            Some(Some(Ok(Err(row)))) => {
                /* hint 的 sid 过期了：这一家也要按番名搜，别因为它是 hint 就跳过。 */
                hint_failed = true;
                tried.push(row);
            }
            _ => {}
        }
    }
    let hint_excluded = hint.is_some() && !hint_failed;

    let mut spawned = set.len();
    for (i, site) in race_sites(&state).into_iter().enumerate() {
        if !source_enabled(&state, site.id) {
            continue;
        }
        if exclude.contains(site.id) {
            continue;
        }
        if hint.is_some_and(|h| h.id == site.id) && hint_excluded {
            continue;
        }
        if broken(site.id) {
            continue;
        }
        spawned += 1;
        let st = state.clone();
        let qq = q.to_string();
        let jj = jp.to_string();
        let yy = year.to_string();
        let delay = SITE_STAGGER * i as u32;
        set.spawn(async move {
            /* 按播放健康度错峰：能播的源先跑，后面的只在前面不合格时才真正出力。 */
            if !delay.is_zero() {
                sleep(delay).await;
            }
            try_source(st, site, &qq, &jj, &yy).await
        });
    }
    if spawned == 0 {
        return no_candidate(&state, exclude, tried, t0);
    }

    let settled = settle(
        &state,
        &mut set,
        deadline,
        &mut cancel,
        hint,
        hint_excluded,
        &mut tried,
        q,
        jp,
        year,
    )
    .await;
    if settled.preempted {
        return preempted(t0);
    }
    if let Some(w) = settled.best {
        return finish_win(&state, key, subject, w, t0);
    }
    mark_pick_bad(&state, key, exclude);
    no_winner(exclude, settled.timed_out, tried, t0)
}

/// 收集并发比赛的结果：首个合格后等 `WIN_SETTLE`，按评分取最高；
/// hint 在 150ms 后失败时补一次按番名的搜索。
#[allow(clippy::too_many_arguments)]
pub(super) async fn settle(
    state: &Arc<AppState>,
    set: &mut JoinSet<Result<Winner, Value>>,
    deadline: tokio::time::Instant,
    cancel: &mut Option<watch::Receiver<u64>>,
    hint: Option<&'static Site>,
    hint_excluded: bool,
    tried: &mut Vec<Value>,
    q: &str,
    jp: &str,
    year: &str,
) -> Settled {
    let mut timed_out = false;
    let mut best: Option<Winner> = None;
    let mut settle_at: Option<tokio::time::Instant> = None;
    let mut hint_search = false;
    /* 这一场的满分：有年份时同年精确命中是 120，没有年份时 100 已是上限。
    到顶就不需要再等窗口 —— 同一身份不会有更高分。 */
    let perfect = if year.trim().is_empty() { 100 } else { 120 };
    loop {
        if let Some(at) = settle_at {
            if tokio::time::Instant::now() >= at {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        tokio::select! {
            _ = sleep_until(deadline) => { timed_out = true; break; }
            _ = async {
                if let Some(at) = settle_at {
                    sleep_until(at).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                break;
            }
            _ = wait_cancel(&mut *cancel) => {
                set.abort_all();
                return Settled { best, timed_out, preempted: true };
            }
            res = set.join_next() => {
                match res {
                    Some(Ok(Ok(w))) => {
                        /* 不是第一个成功就收工：留 350ms 给并发的其它源，
                           最后按 identity score 取最高。hint 命中已在上面提前返回。
                           同分时用近期体检成绩做 tie-break：健康的那家优先。 */
                        let better = best
                            .as_ref()
                            .map(|b| {
                                w.score > b.score
                                    || (w.score == b.score
                                        && health_rank(state, &w.source)
                                            > health_rank(state, &b.source))
                            })
                            .unwrap_or(true);
                        if better {
                            best = Some(w);
                        }
                        if best.as_ref().is_some_and(|b| b.score >= perfect) {
                            /* 满分也要看这一家最近是不是老坏：低健康时不提前收工，
                               让 WIN_SETTLE 里的其它源把这一轮跑完再按分数/健康挑。
                               没有体检样本（total=0）仍走快路径。 */
                            if !best.as_ref().is_some_and(|b| low_health(state, &b.source)) {
                                break;
                            }
                            if settle_at.is_none() {
                                settle_at = Some(tokio::time::Instant::now() + WIN_SETTLE);
                            }
                        } else if settle_at.is_none() {
                            settle_at = Some(tokio::time::Instant::now() + WIN_SETTLE);
                        }
                    }
                    Some(Ok(Err(row))) => {
                        /* hint 是 150ms 之后才失败的：它当时被排除在候选集外，
                           这里补一次按番名的搜索。 */
                        if hint_excluded
                            && !hint_search
                            && row.get("source").and_then(Value::as_str) == hint.map(|h| h.id)
                        {
                            hint_search = true;
                            if let Some(h) = hint {
                                let st = state.clone();
                                let qq = q.to_string();
                                let jj = jp.to_string();
                                let yy = year.to_string();
                                set.spawn(async move { try_source(st, h, &qq, &jj, &yy).await });
                            }
                        }
                        tried.push(row);
                    }
                    Some(Err(_)) => {}
                    None => break,
                }
            }
        }
    }
    set.abort_all();
    Settled {
        best,
        timed_out,
        preempted: false,
    }
}

pub(super) struct Settled {
    pub(super) best: Option<Winner>,
    pub(super) timed_out: bool,
    pub(super) preempted: bool,
}

/// 标题 → (季, 部分, 主名)：与前端 `altSig` 同一口径。
pub(super) struct Sig {
    pub(super) season: u32,
    pub(super) part: u32,
    pub(super) base: String,
}

pub(super) fn fullwidth(c: char) -> char {
    let cp = c as u32;
    if (0xFF01..=0xFF5E).contains(&cp) {
        char::from_u32(cp - 0xFEE0).unwrap_or(c)
    } else {
        c
    }
}

pub(super) fn cn_num(s: &str) -> u32 {
    if let Ok(n) = s.parse::<u32>() {
        return n;
    }
    let chars: Vec<char> = s.chars().collect();
    let digit = |c: char| {
        "一二三四五六七八九"
            .chars()
            .position(|x| x == c)
            .map(|i| i as u32 + 1)
    };
    match chars.as_slice() {
        [a] => digit(*a).unwrap_or(0),
        [a, b] if *b == '十' => digit(*a).map(|n| n * 10).unwrap_or(0),
        ['十', c] => digit(*c).unwrap_or(0),
        [a, b, c] => match (digit(*a), *b, digit(*c)) {
            (Some(t), '十', Some(o)) => t * 10 + o,
            _ => 0,
        },
        _ => 0,
    }
}

pub(super) fn re_part() -> &'static Option<Regex> {
    static R: OnceLock<Option<Regex>> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(
            r"(?:第\s*([0-9]+|[一二三四五六七八九十]+)\s*(?:部分|クール|篇|章)|part\s*\.?\s*([0-9]+))",
        )
        .ok()
    })
}

pub(super) fn re_season() -> &'static Option<Regex> {
    static R: OnceLock<Option<Regex>> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"第\s*([0-9]+|[一二三四五六七八九十]+)\s*(?:季|期|部|作)").ok())
}

pub(super) fn re_season_en() -> &'static Option<Regex> {
    static R: OnceLock<Option<Regex>> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)(?:season|the)\s*([0-9]+)").ok())
}

/// 片名末尾的**裸数字**是季度标记：中文源站大量写成「赛博朋克：边缘行者 2」
/// （不带「第」也不带「季」），以前会被当成片名的一部分，拿第一季的 88 分顶上。
///
/// 只认 1–9 的单数字，且前一个字符不能是数字或字母：
/// - `赛博朋克 2077`（4 位）、`高达 00`（前一位是数字）→ 不动；
/// - `86 不存在的战区`（数字在开头）→ 不动；
/// - `Re:Zero 2` / `葬送的芙莉莲2` → 季度 2。
///
/// 返回 `(季度, 截断位置)`：截断位置是数字本身的下标，片名主体留给 `sig` 去标点。
pub(super) fn trailing_season(t: &str) -> Option<(u32, usize)> {
    let trimmed = t.trim_end_matches(|c: char| c.is_whitespace() || "，。！？…、".contains(c));
    let (i, c) = trimmed.char_indices().next_back()?;
    let n = c.to_digit(10)?;
    if !(1..=9).contains(&n) {
        return None;
    }
    let mut before = trimmed[..i].chars().rev();
    if let Some(p) = before.next() {
        /* 只拦 ASCII 字母/数字：`Re:Zero 2` 前面的空格、`芙莉莲2` 前面的汉字
        都该算季度；`2077` / `00` 的前一位是数字，直接否掉。 */
        if p.is_ascii_digit() || p.is_ascii_alphabetic() {
            return None;
        }
    }
    let base = trimmed[..i].trim_end_matches(|c: char| c.is_whitespace() || "·:：-—".contains(c));
    if base.chars().filter(|c| !c.is_whitespace()).count() < 2 {
        return None;
    }
    Some((n, i))
}

pub(super) fn sig(title: &str) -> Sig {
    let t: String = title
        .chars()
        .map(|c| if c == '\u{3000}' { ' ' } else { fullwidth(c) })
        .collect();
    let mut season = 0u32;
    let mut part = 0u32;
    let roman: &[char] = &['Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ', 'Ⅴ', 'Ⅵ', 'Ⅶ', 'Ⅷ', 'Ⅸ', 'Ⅹ', 'Ⅺ', 'Ⅻ'];
    if let Some(c) = t.chars().find(|c| roman.contains(c)) {
        if let Some(i) = roman.iter().position(|x| *x == c) {
            season = i as u32 + 1;
        }
    }
    let mut t: String = t.chars().filter(|c| !roman.contains(c)).collect();
    if let Some(re) = re_part() {
        if let Some(c) = re.captures(&t) {
            let n = c
                .get(1)
                .or_else(|| c.get(2))
                .map(|m| cn_num(m.as_str()))
                .unwrap_or(0);
            if n > 0 && part == 0 {
                part = n;
            }
            t = re.replace_all(&t, "").to_string();
        }
    }
    if let Some(re) = re_season() {
        if let Some(c) = re.captures(&t) {
            if let Some(m) = c.get(1) {
                let n = cn_num(m.as_str());
                if season == 0 {
                    season = n;
                }
            }
            t = re.replace_all(&t, "").to_string();
        }
    }
    if let Some(re) = re_season_en() {
        if let Some(c) = re.captures(&t) {
            if let Some(m) = c.get(1) {
                if season == 0 {
                    season = m.as_str().parse::<u32>().unwrap_or(0);
                }
            }
            t = re.replace_all(&t, "").to_string();
        }
    }
    if season == 0 {
        if let Some((n, cut)) = trailing_season(&t) {
            season = n;
            t.truncate(cut);
        }
    }
    if season == 0 {
        for k in ["最终季", "最終季", "最终章", "最終章"] {
            if t.contains(k) {
                season = FINAL_SEASON;
                t = t.replace(k, "");
            }
        }
    }
    if part == 0 {
        if t.contains("上半") || t.contains("前篇") || t.contains("前编") {
            part = 1;
        } else if t.contains("下半")
            || t.contains("后篇")
            || t.contains("后编")
            || t.contains("完结篇")
        {
            part = 2;
        }
    }
    let base: String = t
        .chars()
        .filter(|c| {
            !c.is_whitespace()
                && !"《》【】[]（）()·・:：,，.。!！?？~～〜—-_/\\|'\"“”‘’、;；+&".contains(*c)
        })
        .collect::<String>()
        .to_lowercase();
    if part < 1 {
        part = 1;
    }
    Sig { season, part, base }
}

pub(super) fn dice(a: &str, b: &str) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    if av.len() < 2 || bv.len() < 2 {
        return 0.0;
    }
    let mut counts: HashMap<(char, char), i32> = HashMap::new();
    for w in av.windows(2) {
        *counts.entry((w[0], w[1])).or_insert(0) += 1;
    }
    let mut hit = 0usize;
    for w in bv.windows(2) {
        if let Some(n) = counts.get_mut(&(w[0], w[1])) {
            if *n > 0 {
                *n -= 1;
                hit += 1;
            }
        }
    }
    (2.0 * hit as f64) / ((av.len() - 1) as f64 + (bv.len() - 1).max(1) as f64)
}

/// 名字尾巴上多出来的是不是「限定词」。
///
/// 只认分篇/分章这类会把一部作品切成独立条目的词：`追忆篇` / `星霜篇` /
/// `无限列车篇`。剧场版 / OVA 由 `explicit_kind` 单独判，不在这里重复。
pub(super) fn qualifier_tail(extra: &str) -> bool {
    const Q: &[&str] = &["篇", "章", "前篇", "后篇"];
    let e = extra.trim();
    !e.is_empty() && Q.iter().any(|k| e.ends_with(k))
}

/// 片名末尾的**具名分篇**：`夺还篇` / `丧失篇` / `追忆篇` / `无限列车篇`。
///
/// 两个名字都带具名分篇、但分篇名不同，就是两部独立条目；不能因为前半段
/// 相同、Dice 相似度高而互相顶替（2026-12-01 用户点「Re:Zero 第四季 夺还篇」，
/// 源站把「第四季 丧失篇」按 103 分塞了进来，详情标题和集数都错）。
/// 只取末尾 3 个汉字作签名，避免把「爱丽丝篇」和「爱丽丝篇 异界战争」误杀。
pub(super) fn named_part_tail(base: &str) -> Option<String> {
    let t = base.trim();
    if !(t.ends_with('篇') || t.ends_with('章')) {
        return None;
    }
    let tail: String = t
        .chars()
        .rev()
        .take(3)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    Some(tail)
}

