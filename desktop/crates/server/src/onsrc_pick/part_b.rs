use super::*;

pub(super) fn spawn_refresh(
    state: Arc<AppState>,
    q: String,
    year: String,
    subject: String,
    jp: String,
    source: String,
    sid: String,
    cover: String,
    exclude: String,
    key: String,
) {
    {
        let mut g = lock(refreshes());
        if !g.insert(key.clone()) {
            return;
        }
    }
    tokio::spawn(async move {
        let _ = prepare_mode(
            state, &q, &year, &subject, &jp, &source, &sid, &cover, &exclude, &key, true, true,
        )
        .await;
        lock(refreshes()).remove(&key);
    });
}

/// `POST /api/anime/onsrc/prepare {"q","dir","year","subject","jp","source","sid","cover","exclude"}`
/// `exclude` / `excludeSource`：逗号分隔的源 id。死源恢复时传当前源，后端会跳过它
/// （包括同一条作品的缓存），换一家重新比赛。
pub async fn post_prepare(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let b = body_obj(&body);
    let exclude = {
        let a = s_of(&b, "exclude");
        let b2 = s_of(&b, "excludeSource");
        if b2.trim().is_empty() {
            a
        } else {
            format!("{a},{b2}")
        }
    };
    /* 详情一拿到就返回；前 3 集解析在 detail 里已后台起，响应不等它。 */
    axum::Json(
        prepare(
            state,
            &s_of(&b, "q"),
            &s_of(&b, "year"),
            &s_of(&b, "subject"),
            &s_of(&b, "jp"),
            &s_of(&b, "source"),
            &s_of(&b, "sid"),
            &s_of(&b, "cover"),
            &exclude,
        )
        .await,
    )
    .into_response()
}

/// 用户主动打开详情：优先级最高，会叫停正在跑的后台卡片预备。
///
/// `subject` 是 Bangumi 条目 id：首页卡、季度卡、联想项都带它。缓存按
/// subject 落盘，下一次打开直接 sid 详情，不再拿标题去源站猜。`jp` 是原名，
/// 中文名在源站搜不到时用它补一次搜索。
#[allow(clippy::too_many_arguments)]
pub async fn prepare(
    state: Arc<AppState>,
    q: &str,
    year: &str,
    subject: &str,
    jp: &str,
    source: &str,
    sid: &str,
    cover: &str,
    exclude: &str,
) -> Value {
    prepare_entry(
        state, q, year, subject, jp, source, sid, cover, exclude, false,
    )
    .await
}

/// 卡片预备：同一套比赛，但用户一有动作就让路（返回 `pick_preempted`，worker 忽略）。
pub(super) async fn prepare_bg(state: Arc<AppState>, q: &str, year: &str, source: &str, sid: &str) -> Value {
    prepare_entry(state, q, year, "", "", source, sid, "", "", true).await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_entry(
    state: Arc<AppState>,
    q: &str,
    year: &str,
    subject: &str,
    jp: &str,
    source: &str,
    sid: &str,
    cover: &str,
    exclude: &str,
    background: bool,
) -> Value {
    let q = q.trim();
    let year = year.trim();
    let key = pick_key(q, year, subject);
    prepare_mode(
        state, q, year, subject, jp, source, sid, cover, exclude, &key, false, background,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_mode(
    state: Arc<AppState>,
    q: &str,
    year: &str,
    subject: &str,
    jp: &str,
    source: &str,
    sid: &str,
    cover: &str,
    exclude: &str,
    key: &str,
    force: bool,
    background: bool,
) -> Value {
    let t0 = Instant::now();
    if q.is_empty() {
        return json!({"ok": false, "code": "bad_args", "error": "没给要看的番名"});
    }
    if !any_source_enabled(state.as_ref()) {
        return json!({"ok": false, "code": "onsrc_closed", "error": "在线源已关闭"});
    }
    if !background {
        note_user();
    }
    /* 这一轮的候选排除集 = 调用方点名不要的源 + 这部作品 30 分钟内刚死过的源。
    缓存命中也要过这一关：否则用户点掉一个死源，接下来 6 小时还会回到它。 */
    let mut excluded = exclude_set(exclude);
    if let Some(row) = pick_row(&state, key) {
        excluded.extend(recent_bad_sources(&row));
    }
    /* 新鲜命中：0 网络。过期命中：先顶后刷，播放仍走现有解析。
    老缓存没有封面：搜索页（没带 hint 封面）会重跑一次把封面补上；
    库卡自带封面，不为一格灰色图再打一轮源站。 */
    let cover_ok = |row: &Value| {
        /* coverTried 是这一轮的缓存版本标记：老结论（没有它）一律重跑一次，
        顺手把封面和更可靠的源一起补上。 */
        row.get("coverTried").and_then(Value::as_bool) == Some(true) || !row_cover_empty(row)
    };
    if let Some(row) = cache_row(&state, key, &excluded, q) {
        let age = now_secs() - row_at(&row);
        let stale = row_ttl(&row);
        if cover_ok(&row) {
            if age <= FRESH_SECS {
                return pick_response(&state, &row, true, false, ms_since(t0));
            }
            if !force && age <= stale {
                spawn_refresh(
                    state.clone(),
                    q.to_string(),
                    year.to_string(),
                    subject.to_string(),
                    jp.to_string(),
                    source.to_string(),
                    sid.to_string(),
                    cover.to_string(),
                    exclude.to_string(),
                    key.to_string(),
                );
                return pick_response(&state, &row, true, true, ms_since(t0));
            }
        }
    }

    /* 同一个 key 的并发 prepare 串行：后到者等第一个结果，避免同一 query 打两遍。 */
    let lk = key_lock(key);
    let _guard = lk.lock().await;

    if let Some(row) = cache_row(&state, key, &excluded, q) {
        let age = now_secs() - row_at(&row);
        let stale = row_ttl(&row);
        if cover_ok(&row) {
            if age <= FRESH_SECS {
                return pick_response(&state, &row, true, false, ms_since(t0));
            }
            if !force && age <= stale {
                spawn_refresh(
                    state.clone(),
                    q.to_string(),
                    year.to_string(),
                    subject.to_string(),
                    jp.to_string(),
                    source.to_string(),
                    sid.to_string(),
                    cover.to_string(),
                    exclude.to_string(),
                    key.to_string(),
                );
                return pick_response(&state, &row, true, true, ms_since(t0));
            }
        }
    }

    let cancel = if background {
        Some(user_watch().subscribe())
    } else {
        None
    };
    race(
        state.clone(),
        key,
        q,
        year,
        subject,
        jp,
        source,
        sid,
        cover,
        &excluded,
        t0,
        cancel,
    )
    .await
}

pub(super) struct Winner {
    pub(super) source: String,
    pub(super) sid: String,
    pub(super) title: String,
    pub(super) kind: String,
    pub(super) cover: String,
    pub(super) year: String,
    pub(super) status: String,
    pub(super) desc: String,
    pub(super) score: i32,
}

pub(super) fn why_of(v: &Value) -> String {
    v.get("error")
        .and_then(Value::as_str)
        .unwrap_or("这个源没有给出原因")
        .to_string()
}

/// 已知源最近一小时只有失败、没有一次成功：不给它 150ms 头程。
/// （body 被掐、解析源失效这类"当前就是播不了"的源，hint 再准也没用。）
pub(super) fn hint_trusted(state: &AppState, site: &Site) -> bool {
    let now = now_secs();
    let prefix = format!("{PB_VER}|{}|", site.id);
    let mut ok = 0u32;
    let mut bad = 0u32;
    disk_read(probe_cell(), "onsrc_probe.json", state, |doc| {
        let Some(m) = doc.as_object() else { return };
        for (k, v) in m {
            if !k.starts_with(&prefix) {
                continue;
            }
            let ts = v.get("ts").and_then(Value::as_f64).unwrap_or(0.0);
            if now - ts > 3600.0 {
                continue;
            }
            if v.get("ok").and_then(Value::as_bool) == Some(true) {
                ok += 1;
            } else {
                bad += 1;
            }
        }
    });
    !(bad > 0 && ok == 0)
}

pub(super) fn hint_site(state: &AppState, source: &str, sid: &str) -> Option<&'static Site> {
    let src = source.trim();
    let sid = sid.trim();
    if src.is_empty() || sid.is_empty() {
        return None;
    }
    let site = sites::site(src)?;
    if !source_enabled(state, site.id) || !sites::sid_ok(site, sid) {
        return None;
    }
    Some(site)
}

pub(super) fn eps_count(lines: &[Value]) -> usize {
    let mut seen: HashSet<u64> = HashSet::new();
    for l in lines {
        if l.get("vip").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(eps) = l.get("eps").and_then(Value::as_array) {
            for e in eps {
                if let Some(no) = e.get("no").and_then(Value::as_u64) {
                    seen.insert(no);
                }
            }
        }
    }
    seen.len()
}

pub(super) async fn try_hint(site: &'static Site, sid: &str, cover: &str, q: &str) -> Result<Winner, Value> {
    /* hint 已经带着 source+sid：只确认这是哪一条，详情留给打开后的面板。
    以前这里还先拉详情 + 试播，等于每次点库卡都替用户等一轮源站。 */
    /* 身份护栏（零额外网络）：hint 流程不拉详情、拿不到候选标题，只能校验查询名本身与
    hint 自带信息 —— 查询名明确带季号>=2 / 派生作 / 剧场版时盲信 hint 曾直接播错；
    缓存行/换源回写的标题则用 identity_conflict 做季号+派生词一致性检查。 */
    if hint_query_guarded(q) {
        return Err(json!({
            "source": site.id, "why": "hint 与查询季号/派生作不一致", "code": "hint_guard"
        }));
    }
    /* 裸名 / 第一季仍走零网络快路径（race 对带季号/派生作的查询已在入口过滤，不会到这里）。 */
    /* 正常番（裸名 / 第一季 / 第一季同义写法）仍走零网络快路径，体验与速度不变。 */
    Ok(Winner {
        source: site.id.to_string(),
        sid: sid.to_string(),
        title: q.to_string(),
        kind: String::new(),
        cover: cover.trim().to_string(),
        year: String::new(),
        status: String::new(),
        desc: String::new(),
        score: 100,
    })
}

pub(super) fn score_rows(
    rows: &[Value],
    name: &str,
    year: &str,
    pick: &mut Option<(i32, Value)>,
    top: &mut i32,
) {
    for it in rows {
        let sc = item_score(name, year, it);
        if sc > *top {
            *top = sc;
        }
        if sc >= THRESHOLD && pick.as_ref().map(|(b, _)| sc > *b).unwrap_or(true) {
            *pick = Some((sc, it.clone()));
        }
    }
}

pub(super) async fn try_source(
    state: Arc<AppState>,
    site: &'static Site,
    q: &str,
    jp: &str,
    year: &str,
) -> Result<Winner, Value> {
    let base = base_of(&state, site);
    let doc = search_one(&state, site, &base, q).await;
    if doc.get("ok").and_then(Value::as_bool) == Some(false) {
        trip(site.id);
        return Err(json!({"source": site.id, "why": why_of(&doc), "code": "no_search"}));
    }
    let items = doc.as_array().cloned().unwrap_or_default();
    let alt = jp.trim();
    let use_alt = !alt.is_empty() && name_key(alt) != name_key(q);
    let mut pick: Option<(i32, Value)> = None;
    let mut top = 0i32;
    score_rows(&items, q, year, &mut pick, &mut top);
    /* 中文名在源站 0 条 / 全是无关条目时，用 BGM 原名再搜一次。
    这只是第一次遇到该 subject 时补一次；映射命中后不会再有这次请求。 */
    if pick.is_none() && use_alt {
        let doc2 = search_one(&state, site, &base, alt).await;
        if doc2.get("ok").and_then(Value::as_bool) != Some(false) {
            let rows2 = doc2.as_array().cloned().unwrap_or_default();
            score_rows(&rows2, alt, year, &mut pick, &mut top);
        }
    }
    let Some((score, it)) = pick else {
        return Err(json!({
            "source": site.id, "why": "标题/年份/类型对不上", "code": "no_match", "score": top
        }));
    };
    let sid = it
        .get("sid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !sites::sid_ok(site, &sid) {
        return Err(json!({
            "source": site.id, "why": "条目编号不对", "code": "no_match", "score": top
        }));
    }
    let title = it
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let kind = it
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let cover = it
        .get("cover")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let row_year = it
        .get("year")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let status = it
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let desc = it
        .get("desc")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    /* PICK_VER 10：比赛到「这条身份对得上」就结束，不再替每一家拉详情、试第一集。
    详情/起播由打开后的面板按需取；坏源由播放错误和自动换源兜底。
    这样首开只等一轮搜索，而不是等五份详情 + 五次试播。 */
    Ok(Winner {
        source: site.id.to_string(),
        sid,
        title,
        kind,
        cover,
        year: row_year,
        status,
        desc,
        score,
    })
}

pub(super) fn finish_win(state: &AppState, key: &str, subject: &str, w: Winner, t0: Instant) -> Value {
    let prev = pick_row(state, key);
    let keep = |v: String, f: &str| -> String {
        if !v.trim().is_empty() {
            return v;
        }
        prev.as_ref()
            .and_then(|r| r.get(f))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let row = json!({
        "ver": PICK_VER,
        "at": now_secs(),
        "source": w.source,
        "sid": w.sid,
        "subject": subject,
        "title": w.title,
        "kind": keep(w.kind, "kind"),
        "year": keep(w.year, "year"),
        "status": keep(w.status, "status"),
        "desc": keep(w.desc, "desc"),
        "cover": keep(w.cover, "cover"),
        "coverTried": true,
        /* 只确定身份：lines/eps 由前端打开详情时另行取，不在这里假造。 */
        "candidateOnly": true,
        "lines": [],
        "eps": 0,
        "score": w.score,
    });
    pick_write(state, key, &row);
    pick_response(state, &row, false, false, ms_since(t0))
}

/// 选源顺序：近期**能播**比固定梯队更重要（体检成绩来自 onsrc_probe）。
///
/// 只用于这一场比赛；自动换源仍走 `ranked_sites` 的固定梯队。
pub(super) fn race_sites(state: &AppState) -> Vec<&'static Site> {
    let mut rows: Vec<(f64, u8, u64, usize, &'static Site)> = sites::SITES
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let q = source_quality(state, s);
            let score = q.get("score").and_then(Value::as_f64).unwrap_or(0.5);
            let h = q.get("height").and_then(Value::as_u64).unwrap_or(0);
            (score, s.tier, h, i, s)
        })
        .collect();
    rows.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then(a.1.cmp(&b.1))
            .then(b.2.cmp(&a.2))
            .then(a.3.cmp(&b.3))
    });
    rows.into_iter().map(|x| x.4).collect()
}

pub(super) fn fail(code: &str, error: &str, tried: Vec<Value>, t0: Instant) -> Value {
    json!({
        "ok": false, "code": code, "error": error, "tried": tried, "ms": ms_since(t0)
    })
}

/// 这一家最近的真实体检成绩（0–1，已平滑）；没有样本按 0.5。
pub(super) fn health_rank(state: &AppState, source: &str) -> f64 {
    sites::site(source)
        .map(|s| {
            source_quality(state, s)
                .get("score")
                .and_then(Value::as_f64)
                .unwrap_or(0.5)
        })
        .unwrap_or(0.5)
}

/// 低健康：样本够多、成功率明显偏低。这类源即使身份分满分也不值得独占首开。
pub(super) fn low_health(state: &AppState, source: &str) -> bool {
    let Some(site) = sites::site(source) else {
        return false;
    };
    let q = source_quality(state, site);
    let total = q.get("total").and_then(Value::as_u64).unwrap_or(0);
    let score = q.get("score").and_then(Value::as_f64).unwrap_or(0.5);
    total >= HEALTH_MIN_SAMPLES && score < HEALTH_LOW
}

/// 一家候选都没有：全被排除时说「没有别的在线源」，否则是源站暂时不可用。
pub(super) fn no_candidate(
    state: &AppState,
    exclude: &HashSet<String>,
    tried: Vec<Value>,
    t0: Instant,
) -> Value {
    let left = sites::SITES
        .iter()
        .any(|s| source_enabled(state, s.id) && !exclude.contains(s.id));
    if !left {
        fail("no_match", "没有别的在线源，可以走资源下载", tried, t0)
    } else {
        fail("onsrc_unavailable", "源站暂时都不可用", tried, t0)
    }
}

