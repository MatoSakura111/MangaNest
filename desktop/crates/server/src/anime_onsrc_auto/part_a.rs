use super::*;

/// 换源总预算：这是**期望上限**，不是每源超时。
/// 成功立即返回；单源预算 = 剩余时间 / 剩余源数（下限 1.5s），
/// 前面源快速失败会把时间让给后面的源。不要在代码里另写 7s/8s/4s。
pub(super) const SWITCH_BUDGET: Duration = Duration::from_secs(15);

/// 起播期接力总预算（比播放中兜底略宽，允许把 5 个源依次试完）。
pub(super) const STARTUP_BUDGET: Duration = Duration::from_secs(20);

pub(super) const MIN_SITE_BUDGET: Duration = Duration::from_millis(1500);

pub(super) const SUB_TIMEOUT_SECS: u64 = 12;

pub(super) const SUB_MAX_BYTES: usize = 256 * 1024;

pub(super) fn elapsed_ms(t0: Instant) -> i64 {
    t0.elapsed().as_millis() as i64
}

pub(super) fn ms(num: u128) -> i64 {
    num.min(i64::MAX as u128) as i64
}

pub(super) fn fail(
    code: &str,
    error: String,
    tried: Vec<Value>,
    budget_ms: i64,
    t0: Instant,
    timed_out: bool,
) -> Value {
    json!({
        "ok": false,
        "code": code,
        "error": error,
        "tried": tried,
        "budgetMs": budget_ms,
        "elapsedMs": elapsed_ms(t0),
        "timedOut": timed_out,
    })
}

pub(super) fn why_of(v: &Value) -> String {
    v.get("error")
        .and_then(Value::as_str)
        .unwrap_or("这个源没有给出原因")
        .to_string()
}

/// 总预算按模式取：起播接力 20s，播放中兜底 15s。
pub(super) fn budget_of(startup: bool) -> Duration {
    if startup {
        STARTUP_BUDGET
    } else {
        SWITCH_BUDGET
    }
}

/// 过期代次的统一失败响应。
pub(super) fn stale_gen_fail(budget: Duration, t0: Instant) -> Value {
    fail(
        "stale_gen",
        "stale_gen".into(),
        Vec::new(),
        ms(budget.as_millis()),
        t0,
        false,
    )
}

/// `POST /api/anime/onsrc/auto` —— 当前源失败后，在总预算内静默找下一个源。
pub async fn auto(
    state: Arc<AppState>,
    title: &str,
    ep: &str,
    year: &str,
    from: &str,
    subject: &str,
    pos: Option<f64>,
) -> Value {
    let mut out = auto_with_gen_exclude(
        state, title, ep, year, from, subject, pos, 0, false, &[],
    )
    .await;
    if let Some(o) = out.as_object_mut() {
        o.remove("excluded");
    }
    out
}

/// 带代次（gen）与起播期（startup）标记的跨源兜底。
///
/// `gen` 过期时入口立刻返回 `stale_gen`；真正写缓存/记自动次数之前还会复查一次，
/// 过期则既不写 `record_switch_win` 缓存、也不占用自动换源计数。
#[allow(clippy::too_many_arguments)]
pub async fn auto_with_gen(
    state: Arc<AppState>,
    title: &str,
    ep: &str,
    year: &str,
    from: &str,
    subject: &str,
    pos: Option<f64>,
    gen: u64,
    startup: bool,
) -> Value {
    auto_with_gen_exclude(
        state, title, ep, year, from, subject, pos, gen, startup, &[],
    )
    .await
}

/// 从 `/auto` 请求体解析 `exclude`：兼容 JSON 数组 `["girigiri","age"]`
/// 与逗号分隔字符串 `"girigiri,age"`（也容忍数组里混入字符串），去空白转小写。
pub(super) fn parse_exclude(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        let k = raw.trim().to_ascii_lowercase();
        if !k.is_empty() && !out.contains(&k) {
            out.push(k);
        }
    };
    match v {
        Some(Value::Array(items)) => {
            for it in items {
                if let Some(s) = it.as_str() {
                    push(s);
                }
            }
        }
        Some(Value::String(s)) => {
            for part in s.split(',') {
                push(part);
            }
        }
        _ => {}
    }
    out
}

/// 纯函数：按 `from` 与 `exclude` 过滤候选源 key，保持原有优先顺序。
pub(super) fn filter_candidates(
    ranked: Vec<&'static Site>,
    from: &str,
    exclude: &[String],
) -> Vec<&'static Site> {
    let from = from.trim().to_ascii_lowercase();
    ranked
        .into_iter()
        .filter(|s| {
            let id = s.id.to_ascii_lowercase();
            id != from && !exclude.iter().any(|e| e == &id)
        })
        .collect()
}

/// 带 `exclude`（已失败源 key 列表）的跨源兜底；`exclude` 在构建候选时过滤掉，
/// 避免前端多轮 `/auto` 反复撞同一家失败源。
#[allow(clippy::too_many_arguments)]
pub async fn auto_with_gen_exclude(
    state: Arc<AppState>,
    title: &str,
    ep: &str,
    year: &str,
    from: &str,
    subject: &str,
    pos: Option<f64>,
    gen: u64,
    startup: bool,
    exclude: &[String],
) -> Value {
    let t0 = Instant::now();
    let budget = budget_of(startup);
    if !enter_play_gen(gen) {
        return stale_gen_fail(budget, t0);
    }
    if !any_source_enabled(state.as_ref()) {
        return fail(
            "onsrc_closed",
            "在线源已关闭".into(),
            Vec::new(),
            ms(budget.as_millis()),
            t0,
            false,
        );
    }
    // 起播期：显式 startup=true 或当前还没出首帧（playing_at==0）均按起播接力处理。
    let effective_startup = startup || is_startup_scene(state.as_ref());
    if let Err((code, why)) = allow_auto_mode(state.as_ref(), effective_startup) {
        return fail(code, why, Vec::new(), ms(budget.as_millis()), t0, false);
    }
    let ranked: Vec<&'static Site> = ranked_sites(state.as_ref())
        .into_iter()
        .filter(|s| source_enabled(state.as_ref(), s.id))
        .collect();
    let candidates = filter_candidates(ranked, from, exclude);
    let mut got = run_switch_mode(
        state,
        title,
        ep,
        year,
        subject,
        pos,
        candidates,
        false,
        effective_startup,
        gen,
    )
    .await;
    if !is_play_gen_current(gen) {
        return stale_gen_fail(budget, t0);
    }
    if let Some(o) = got.as_object_mut() {
        o.insert("gen".into(), json!(gen));
        o.insert("excluded".into(), json!(exclude));
    }
    got
}

/// 当前是否处于"还没出首帧"的起播场景。
pub(super) fn is_startup_scene(state: &AppState) -> bool {
    let g = lock(&state.onsrc_guard);
    g.playing_at <= 0.0
}

/// 提交换源赢家并更新缓存/闸门记录。
pub(super) fn commit_switch_win(
    state: &AppState,
    subject: &str,
    title: &str,
    year: &str,
    mut got: Value,
    manual: bool,
    startup: bool,
) -> Value {
    if let Some(o) = got.as_object_mut() {
        o.insert(if manual { "manual" } else { "auto" }.into(), json!(true));
    }
    crate::onsrc_pick::record_switch_win(state, subject, title, year, &got);
    if manual {
        note_manual(state);
    } else {
        note_auto_mode(state, startup);
    }
    got
}

/// 换源唯一执行路径：跨源按波次并发探测（源内串行、跨源并行）、成功立即取消同波次
/// 其余候选并返回。`manual = true` 时只跑用户指定的那一个源。播放中兜底 15s / 2 路波次，
/// 起播接力 20s / 3 路波次；同 host 的候选绝不放进同一波次，避免同站并发触发 WAF。
#[allow(clippy::too_many_arguments)]
pub(super) async fn run_switch(
    state: Arc<AppState>,
    title: &str,
    ep: &str,
    year: &str,
    subject: &str,
    pos: Option<f64>,
    candidates: Vec<&'static Site>,
    manual: bool,
) -> Value {
    run_switch_mode(
        state, title, ep, year, subject, pos, candidates, manual, false, 0,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_switch_mode(
    state: Arc<AppState>,
    title: &str,
    ep: &str,
    year: &str,
    subject: &str,
    pos: Option<f64>,
    candidates: Vec<&'static Site>,
    manual: bool,
    startup: bool,
    gen: u64,
) -> Value {
    let t0 = Instant::now();
    let total_budget = budget_of(startup);
    let title = title.trim();
    let ep = ep.trim();
    if title.is_empty() || ep.is_empty() || !ep.bytes().all(|b| b.is_ascii_digit()) {
        return fail(
            "bad_args",
            "番名/集号不对".into(),
            Vec::new(),
            ms(total_budget.as_millis()),
            t0,
            false,
        );
    }
    if candidates.is_empty() {
        return fail(
            if manual { "no_source" } else { "all_failed" },
            if manual { "没选源".into() } else { "没有可用的源".into() },
            Vec::new(),
            ms(total_budget.as_millis()),
            t0,
            false,
        );
    }
    let mut tried: Vec<Value> = Vec::new();
    let mut timed_out = false;
    let wave_size = if manual {
        1
    } else if startup {
        3
    } else {
        2
    };
    let waves = build_waves(state.as_ref(), candidates, wave_size);
    let total_waves = waves.len();
    for (wi, wave) in waves.iter().enumerate() {
        let remain = total_budget.saturating_sub(t0.elapsed());
        if remain.is_zero() {
            timed_out = true;
            break;
        }
        let left = (total_waves - wi) as u32;
        let budget = (remain / left).max(MIN_SITE_BUDGET).min(remain);
        let mut set = tokio::task::JoinSet::new();
        for &site in wave.iter() {
            let st = state.clone();
            let t = title.to_string();
            let e = ep.to_string();
            let y = year.to_string();
            set.spawn(async move {
                let ts = Instant::now();
                let res = tokio::time::timeout(budget, try_site(&st, site, &t, &e, &y, pos)).await;
                (site, ts.elapsed(), res)
            });
        }
        while let Some(joined) = set.join_next().await {
            let Ok((site, dt, outcome)) = joined else {
                continue;
            };
            match outcome {
                Ok(Ok(got)) => {
                    set.abort_all();
                    // 写缓存/记自动次数之前复查代次：过期则绝不落缓存、不占配额。
                    if !manual && !is_play_gen_current(gen) {
                        return stale_gen_fail(total_budget, t0);
                    }
                    return commit_switch_win(
                        state.as_ref(),
                        subject,
                        title,
                        year,
                        got,
                        manual,
                        startup,
                    );
                }
                Ok(Err((code, why))) => tried.push(json!({
                    "source": site.id,
                    "why": why,
                    "code": code,
                    "ms": ms(dt.as_millis()),
                })),
                Err(_) => {
                    timed_out = true;
                    tried.push(json!({
                        "source": site.id,
                        "why": "超过分配预算",
                        "code": "timeout",
                        "ms": ms(dt.as_millis()),
                    }));
                }
            }
        }
    }
    all_failed_result(tried, manual, timed_out, total_budget, t0)
}

/// 全部候选失败后的统一失败响应（按 manual/超时/首个原因挑文案）。
pub(super) fn all_failed_result(
    tried: Vec<Value>,
    manual: bool,
    timed_out: bool,
    total_budget: Duration,
    t0: Instant,
) -> Value {
    let code = if timed_out { "timeout" } else { "all_failed" };
    let error = if manual {
        if timed_out {
            "换源超时".to_string()
        } else {
            tried
                .first()
                .and_then(|t| t.get("why"))
                .and_then(Value::as_str)
                .unwrap_or("这个源没有这一集")
                .to_string()
        }
    } else if timed_out {
        "找源超时，已试过的源都没能在预算内起播".to_string()
    } else {
        "所有源都没找到能播的线路".to_string()
    };
    fail(
        code,
        error,
        tried,
        ms(total_budget.as_millis()),
        t0,
        timed_out,
    )
}

/// 候选源对应的出网 host（用于同波次去重，保证同站绝不同时并发）。
pub(super) fn site_host(state: &AppState, site: &Site) -> String {
    host_of(&base_of(state, site))
}

/// 按波次宽度切分候选：每个波次内 host 两两不同，重复 host 的候选顺延到后面的波次；
/// 顺延后仍保持原有优先顺序。纯逻辑，便于单测。
pub(super) fn build_waves<'a>(
    state: &AppState,
    candidates: Vec<&'static Site>,
    wave_size: usize,
) -> Vec<Vec<&'static Site>> {
    let width = wave_size.max(1);
    let mut waves: Vec<Vec<&'static Site>> = Vec::new();
    let mut hosts: Vec<Vec<String>> = Vec::new();
    for site in candidates {
        let host = site_host(state, site);
        let slot = waves
            .iter()
            .zip(hosts.iter())
            .position(|(w, h)| w.len() < width && !h.contains(&host));
        match slot {
            Some(i) => {
                waves[i].push(site);
                hosts[i].push(host);
            }
            None => {
                waves.push(vec![site]);
                hosts.push(vec![host]);
            }
        }
    }
    waves
}

pub(super) fn source_error_at(state: &AppState, source: &str, t0: Instant, timed_out: bool) -> Value {
    let mut out = source_error(state, source);
    if let Some(o) = out.as_object_mut() {
        o.insert("budgetMs".into(), json!(ms(SWITCH_BUDGET.as_millis())));
        o.insert("elapsedMs".into(), json!(elapsed_ms(t0)));
        o.insert("timedOut".into(), json!(timed_out));
    }
    out
}

/// `POST /api/anime/onsrc/pick` —— 手动指定源换源（只试这一家）。
pub async fn pick(
    state: Arc<AppState>,
    title: &str,
    ep: &str,
    year: &str,
    source: &str,
    subject: &str,
    pos: Option<f64>,
) -> Value {
    let t0 = Instant::now();
    let Some(site) = sites::site(source) else {
        return source_error_at(state.as_ref(), source, t0, false);
    };
    if !source_enabled(state.as_ref(), site.id) {
        return source_error_at(state.as_ref(), source, t0, false);
    }
    run_switch(state, title, ep, year, subject, pos, vec![site], true).await
}

pub(super) async fn try_site(
    state: &Arc<AppState>,
    site: &Site,
    title: &str,
    ep: &str,
    year: &str,
    pos: Option<f64>,
) -> Result<Value, (&'static str, String)> {
    let base = base_of(state, site);
    let found = search_one(state, site, &base, title).await;
    if found.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(("no_search", why_of(&found)));
    }
    let items = found.as_array().cloned().unwrap_or_default();
    // 名称/季度对不上就继续下一个源，**绝不拿第一条乱配**（见 documented 2026-12-01）。
    let Some(sid) = pick_sid(&items, title, year) else {
        return Err(("no_match", "标题/季度/年份/类型对不上".into()));
    };
    let det = detail(state.clone(), &sid, site.id).await;
    if det.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(("detail_failed", why_of(&det)));
    }
    let lines = det
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if lines.is_empty() {
        return Err(("detail_failed", "详情页没有给出线路".into()));
    }
    // 集号护栏：候选源线路里必须确有目标集号，否则淘汰该候选继续下一个源，
    // 绝不静默落到首集或第 1 集返回成功。
    if !lines_have_ep(&lines, ep) {
        return Err(("no_ep", "这个源没有这一集".into()));
    }
    let Some(line) = pick_ep_line(&lines, ep) else {
        return Err(("no_ep", "这个源没有这一集".into()));
    };
    let mut got = switch(state.clone(), &sid, ep, &line, site.id, pos).await;
    if got.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(("resolve_failed", why_of(&got)));
    }
    if let Some(o) = got.as_object_mut() {
        o.insert("source".into(), json!(site.id));
        o.insert("sid".into(), json!(sid));
        o.insert("label".into(), json!(site.label));
        o.insert("line".into(), json!(line));
        o.insert("cur".into(), json!(line.parse::<u32>().ok()));
        o.insert("lines".into(), Value::Array(lines.clone()));
    }
    if !response_matches_ep(&got, &lines, ep) {
        return Err(("no_ep", "这个源没有这一集".into()));
    }
    Ok(got)
}

pub(super) fn pick_sid(items: &[Value], title: &str, year: &str) -> Option<String> {
    /* 与 prepare 的 try_source 同一口径：item_score ≥ THRESHOLD 才要，
    取分最高的一条。以前用 name_key 包含 + 「找不到就第一条」，搜「边缘行者 2」
    会把第一季（88 分）当成匹配，正是用户截图里的货不对板。 */
    let mut best: Option<(i32, &Value)> = None;
    for it in items {
        let sc = item_score(title, year, it);
        if sc >= THRESHOLD && best.map(|(b, _)| sc > b).unwrap_or(true) {
            best = Some((sc, it));
        }
    }
    best.and_then(|(_, it)| it.get("sid").and_then(Value::as_str))
        .map(str::to_string)
}

pub(super) fn pick_ep_line(lines: &[Value], ep: &str) -> Option<String> {
    let no = ep.parse::<u32>().ok()?;
    lines
        .iter()
        .filter(|l| l.get("vip").and_then(Value::as_bool) != Some(true))
        .find(|l| {
            l.get("eps")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .any(|e| e.get("no").and_then(Value::as_u64) == Some(no as u64))
                })
                .unwrap_or(false)
        })
        .and_then(|l| l.get("line").and_then(Value::as_u64))
        .map(|n| n.to_string())
}

/// 某条线路的 `eps` 列表里是否有集号等于 `target` 的集（`no` 或 `e` 字段）。
pub(super) fn line_has_ep(line: &Value, target: u64) -> bool {
    let Some(eps) = line.get("eps").and_then(Value::as_array) else {
        return false;
    };
    eps.iter().any(|e| {
        e.get("no")
            .or_else(|| e.get("e"))
            .and_then(Value::as_u64)
            == Some(target)
    })
}

/// 集号护栏纯判定：`lines` 中任一线路确有目标集号则通过；
/// `lines` 为空（无集号信息）视为不通过，避免无校验地落到首集。
pub(super) fn lines_have_ep(lines: &[Value], ep: &str) -> bool {
    let Ok(target) = ep.trim().parse::<u64>() else {
        return false;
    };
    if lines.is_empty() {
        return false;
    }
    lines.iter().any(|l| line_has_ep(l, target))
}

/// 候选响应校验：`cur`（候选线路号）必须对应目标集号，且该线路 `eps` 含目标集号。
/// `cur == None`（例如非数字线路号）时退回 `lines_have_ep` 判定。
pub(super) fn response_matches_ep(got: &Value, lines: &[Value], ep: &str) -> bool {
    let Ok(target) = ep.trim().parse::<u64>() else {
        return false;
    };
    if !lines_have_ep(lines, ep) {
        return false;
    }
    match got.get("cur").and_then(Value::as_u64) {
        Some(cur) => lines
            .iter()
            .find(|l| l.get("line").and_then(Value::as_u64) == Some(cur))
            .map(|l| line_has_ep(l, target))
            .unwrap_or(false),
        None => true,
    }
}

/// `POST /api/anime/onsrc/auto {"title","ep","year","source","subject","pos","gen","startup","exclude"}`
/// —— 静默跨源兜底；`gen` 用于防旧请求覆盖，`startup=true` 表示首次起播接力，
/// `exclude` 为已失败源 key 列表（数组或逗号字符串），构建候选时过滤掉。
pub async fn post_auto(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let _busy = crate::onsrc_busy::Busy::begin();
    let b = body_obj(&body);
    let pos = b.get("pos").and_then(Value::as_f64);
    let gen = b.get("gen").and_then(Value::as_u64).unwrap_or(0);
    let startup = b
        .get("startup")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let exclude = parse_exclude(b.get("exclude"));
    axum::Json(
        auto_with_gen_exclude(
            state,
            &s_of(&b, "title"),
            &s_of(&b, "ep"),
            &s_of(&b, "year"),
            &s_of(&b, "source"),
            &s_of(&b, "subject"),
            pos,
            gen,
            startup,
            &exclude,
        )
        .await,
    )
    .into_response()
}

/// `POST /api/anime/onsrc/pick {"title","ep","year","source","subject","pos"}` —— 手动选源。
pub async fn post_pick(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let _busy = crate::onsrc_busy::Busy::begin();
    let b = body_obj(&body);
    let pos = b.get("pos").and_then(Value::as_f64);
    axum::Json(
        pick(
            state,
            &s_of(&b, "title"),
            &s_of(&b, "ep"),
            &s_of(&b, "year"),
            &s_of(&b, "source"),
            &s_of(&b, "subject"),
            pos,
        )
        .await,
    )
    .into_response()
}

pub(super) fn set_status(state: &AppState, status: Value) {
    let mut w = match state.sub_status.write() {
        Ok(w) => w,
        Err(e) => e.into_inner(),
    };
    *w = status;
}

pub(super) fn status(state: &AppState, ok: Option<bool>, code: &str, error: &str, host: &str, applied: usize) {
    set_status(
        state,
        json!({
            "ok": ok,
            "at": if ok.is_some() || !code.is_empty() { now_secs() } else { 0 },
            "host": host,
            "applied": applied,
            "code": code,
            "error": error,
        }),
    );
}

pub async fn get_subscription_status(State(state): State<Arc<AppState>>) -> Response {
    let st = match state.sub_status.read() {
        Ok(r) => r.clone(),
        Err(e) => e.into_inner().clone(),
    };
    axum::Json(st).into_response()
}

pub(crate) fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(o[0] == 0
                || o[0] == 10
                || o[0] == 127
                || (o[0] == 169 && o[1] == 254)
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
                || (o[0] == 100 && (64..=127).contains(&o[1]))
                || o[0] >= 224)
        }
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg[0] & 0xfe00) == 0xfc00
                || (seg[0] & 0xffc0) == 0xfe80)
        }
    }
}

pub(crate) async fn is_safe_http_url(raw: &str) -> bool {
    let Ok(u) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if !matches!(u.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    host_allowed(host).await
}

pub(super) async fn host_allowed(host: &str) -> bool {
    let bare = host
        .split(':')
        .next()
        .unwrap_or("")
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if bare.is_empty() || bare == "localhost" || bare.ends_with(".local") {
        return false;
    }
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return is_public_ip(ip);
    }
    match tokio::net::lookup_host((bare.clone(), 443)).await {
        Ok(addrs) => {
            let mut any = false;
            for a in addrs {
                any = true;
                if !is_public_ip(a.ip()) {
                    return false;
                }
            }
            any
        }
        Err(_) => false,
    }
}

pub(super) fn sub_client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(SUB_TIMEOUT_SECS))
            .timeout(Duration::from_secs(SUB_TIMEOUT_SECS))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default()
    })
}

pub(super) async fn fetch_sub(url: &str) -> Result<String, &'static str> {
    let client = sub_client();
    let mut cur = reqwest::Url::parse(url).map_err(|_| "bad_url")?;
    for _ in 0..=2 {
        let resp = client.get(cur.clone()).send().await.map_err(|e| {
            if e.is_timeout() || e.is_connect() {
                "timeout"
            } else {
                "http_error"
            }
        })?;
        if resp.status().is_redirection() {
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("http_error")?;
            let next = cur.join(loc).map_err(|_| "http_error")?;
            if next.scheme() != "https" {
                return Err("url_not_https");
            }
            let h = next.host_str().unwrap_or("");
            if !host_allowed(h).await {
                return Err("host_blocked");
            }
            cur = next;
            continue;
        }
        if !resp.status().is_success() {
            return Err("http_error");
        }
        if resp.content_length().unwrap_or(0) > SUB_MAX_BYTES as u64 {
            return Err("too_large");
        }
        let bytes = resp.bytes().await.map_err(|_| "http_error")?;
        if bytes.len() > SUB_MAX_BYTES {
            return Err("too_large");
        }
        return String::from_utf8(bytes.to_vec()).map_err(|_| "bad_json");
    }
    Err("too_many_redirects")
}

pub(super) fn code_text(code: &str) -> &'static str {
    match code {
        "url_empty" => "没填订阅地址",
        "url_not_https" => "订阅地址必须是 HTTPS",
        "host_blocked" => "订阅地址指向本机或私网，已拒绝",
        "timeout" => "拉取超时",
        "http_error" | "bad_url" => "订阅服务器返回错误",
        "bad_json" => "订阅内容不是合法 JSON",
        "too_large" => "订阅内容超过 256KB",
        "too_many_redirects" => "重定向超过 2 跳",
        "no_known_source" => "订阅里没有已知的源",
        _ => "订阅更新失败",
    }
}

