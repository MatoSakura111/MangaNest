use super::*;

/// 换源总预算：这是**期望上限**，不是每源超时。
/// 成功立即返回；单源预算 = 剩余时间 / 剩余源数（下限 1.5s），
/// 前面源快速失败会把时间让给后面的源。不要在代码里另写 7s/8s/4s。
pub(super) const SWITCH_BUDGET: Duration = Duration::from_secs(15);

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
    let t0 = Instant::now();
    if !any_source_enabled(state.as_ref()) {
        return fail(
            "onsrc_closed",
            "在线源已关闭".into(),
            Vec::new(),
            ms(SWITCH_BUDGET.as_millis()),
            t0,
            false,
        );
    }
    if let Err((code, why)) = allow_auto(state.as_ref()) {
        return fail(code, why, Vec::new(), ms(SWITCH_BUDGET.as_millis()), t0, false);
    }
    let candidates: Vec<&'static Site> = ranked_sites(state.as_ref())
        .into_iter()
        .filter(|s| s.id != from.trim() && source_enabled(state.as_ref(), s.id))
        .collect();
    run_switch(state, title, ep, year, subject, pos, candidates, false).await
}

/// 提交换源赢家并更新缓存/闸门记录。
pub(super) fn commit_switch_win(
    state: &AppState,
    subject: &str,
    title: &str,
    year: &str,
    mut got: Value,
    manual: bool,
) -> Value {
    if let Some(o) = got.as_object_mut() {
        o.insert(if manual { "manual" } else { "auto" }.into(), json!(true));
    }
    crate::onsrc_pick::record_switch_win(state, subject, title, year, &got);
    if manual {
        note_manual(state);
    } else {
        note_auto(state);
    }
    got
}

/// 换源唯一执行路径：跨源按 2 路并发波次探测（源内串行、跨源并行、候选并发 ≤ 2）、
/// 成功立即取消同波次其余候选并返回。`manual = true` 时只跑用户指定的那一个源。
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
    let t0 = Instant::now();
    let title = title.trim();
    let ep = ep.trim();
    if title.is_empty() || ep.is_empty() || !ep.bytes().all(|b| b.is_ascii_digit()) {
        return fail(
            "bad_args",
            "番名/集号不对".into(),
            Vec::new(),
            ms(SWITCH_BUDGET.as_millis()),
            t0,
            false,
        );
    }
    if candidates.is_empty() {
        return fail(
            if manual { "no_source" } else { "all_failed" },
            if manual { "没选源".into() } else { "没有可用的源".into() },
            Vec::new(),
            ms(SWITCH_BUDGET.as_millis()),
            t0,
            false,
        );
    }
    let mut tried: Vec<Value> = Vec::new();
    let mut timed_out = false;
    let wave_size = if manual { 1 } else { 2 };
    let waves: Vec<&[&'static Site]> = candidates.chunks(wave_size).collect();
    let total_waves = waves.len();
    for (wi, wave) in waves.into_iter().enumerate() {
        let remain = SWITCH_BUDGET.saturating_sub(t0.elapsed());
        if remain.is_zero() {
            timed_out = true;
            break;
        }
        let left = (total_waves - wi) as u32;
        let budget = (remain / left).max(MIN_SITE_BUDGET).min(remain);
        let mut set = tokio::task::JoinSet::new();
        for &site in wave {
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
                    return commit_switch_win(state.as_ref(), subject, title, year, got, manual);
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
        ms(SWITCH_BUDGET.as_millis()),
        t0,
        timed_out,
    )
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
        o.insert("lines".into(), Value::Array(lines));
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

/// `POST /api/anime/onsrc/auto {"title","ep","year","source","subject","pos"}` —— 静默跨源兜底。
pub async fn post_auto(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let _busy = crate::onsrc_busy::Busy::begin();
    let b = body_obj(&body);
    let pos = b.get("pos").and_then(Value::as_f64);
    axum::Json(
        auto(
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

