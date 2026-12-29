use super::*;

pub(super) async fn site_detail(site: &Site, base: &str, sid: &str) -> Result<Detail, NetErr> {    match site.id {
        "girigiri" => {
            let api = if site.api_default.is_empty() {
                base
            } else {
                site.api_default
            };
            let url = format!("{api}/api.php/Vod/get_detail?vod_id={sid}");
            let text = net_text(&url, Some(&format!("{base}/")), 15).await?;
            let doc = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
            let d = sites::gg_parse_detail(&doc);
            /* 这一个源是**免费预解析**：详情里 `vod_play_url` 已经带了每条线
               每一集的 MP4 直链，顺手写进解析缓存，点哪一集都不用再出网。 */
            prefill_gg(base, sid, &d, &doc);
            Ok(d)
        }
        "akianime" => {
            let url = format!("{base}/bgmdetail/{sid}.html");
            let html = net_text(&url, Some(&format!("{base}/")), FETCH_TIMEOUT).await?;
            Ok(sites::aki_parse_detail(&html, sid))
        }
        "mxdm" => {
            let url = format!("{base}/detail/{sid}/");
            let html = net_text(&url, Some(&format!("{base}/")), FETCH_TIMEOUT).await?;
            Ok(sites::mx_parse_detail(&html, sid))
        }
        "anime7" => {
            let url = format!("{base}/vod-detail/{sid}/");
            let html = net_text(&url, Some(&format!("{base}/")), 18).await?;
            Ok(sites::a7_parse_detail(&html))
        }
        _ => {
            let url = format!("{base}/detail/{sid}");
            let html = net_text(&url, Some(&format!("{base}/")), FETCH_TIMEOUT).await?;
            Ok(sites::age_parse_detail(&html))
        }
    }
}

/// girigiri 的 `vod_play_url` 一次就给了每条线每一集的直链：
/// 详情拿到后顺手写进解析缓存，之后点任何一集都**零解析**。
///
/// 其它源每集还要开一次播放页，全部预解析 = N 个请求，会吃网络和站方限流，
/// 所以只在这一个源上做「免费」的那份。
pub(super) fn prefill_gg(base: &str, sid: &str, d: &Detail, doc: &Value) {
    for l in &d.lines {
        for e in &l.eps {
            let vurl = sites::gg_play_url(doc, l.line, &e.no.to_string());
            if vurl.is_empty() {
                continue;
            }
            let key = format!("m3u8|girigiri|{base}|{sid}|{}|{}", l.line, e.no);
            cache_put(&key, &json!({"vurl": vurl, "Referer": format!("{base}/")}));
        }
    }
}

pub async fn detail(state: Arc<AppState>, sid: &str, source: &str) -> Value {
    let sid = sid.trim();
    let Some(site) = pick_site(&state, source) else {
        return bad_source(&state, source);
    };
    if !sid_ok(site, sid) {
        return json!({"ok": false, "error": "sid 不对"});
    }
    let base = base_of(&state, site);
    let key = format!("detail|{}|{base}|{sid}", site.id);
    if let Some(hit) = cache_get(&key, TTL_DETAIL) {
        return decorate_detail(hit, site, sid, &state);
    }
    if let Some(row) = map_hit(&state, site.id, "details", sid, MAP_TTL_DETAIL) {
        if row
            .get("lines")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            let hit = json!({
                "title": row.get("title").cloned().unwrap_or_else(|| json!("")),
                "lines": row.get("lines").cloned().unwrap_or_else(|| json!([])),
                "desc": row.get("desc").cloned().unwrap_or_else(|| json!("")),
                "year": row.get("year").cloned().unwrap_or_else(|| json!("")),
                "kind": row.get("kind").cloned().unwrap_or_else(|| json!("")),
                "status": row.get("status").cloned().unwrap_or_else(|| json!("")),
            });
            cache_put(&key, &hit);
            return decorate_detail(hit, site, sid, &state);
        }
    }
    let got = match site_detail(site, &base, sid).await {
        Ok(d) => d,
        Err(e) => {
            return json!({
                "ok": false, "source": site.id,
                "error": format!("{} 详情没拿到（{}）", site.label, e.why()),
            })
        }
    };
    if got.lines.is_empty() {
        return json!({
            "ok": false, "source": site.id,
            "error": format!("{} 上这部只挂了加密线路，播不了 —— 改走下载，或者换一部试试", site.label),
        });
    }
    /* 非 GiriGiri：详情只有集号，每集还得开一次播放页。这里只预取默认线路的
       前 3 集，串行 + 间隔，别把站方打成限流；GiriGiri 在 site_detail 里已经
       全部预填（零额外请求）。 */
    if site.id != "girigiri" {
        if let Some(first) = order_lines(&state, site, got.lines.clone()).first() {
            let st = state.clone();
            let site_id = site.id;
            let sid2 = sid.to_string();
            let line = first.line.to_string();
            let eps: Vec<String> = first.eps.iter().take(3).map(|e| e.no.to_string()).collect();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let Some(site) = pick_site(&st, site_id) else { return };
                for ep in eps {
                    let _ = resolve_cached(&st, site, &sid2, &line, &ep).await;
                    tokio::time::sleep(Duration::from_millis(350)).await;
                }
            });
        }
    }
    let hit = json!({
        "title": got.title,
        "lines": got.lines.iter().map(|l| l.to_json()).collect::<Vec<_>>(),
        "desc": got.desc,
        "year": got.year,
        "kind": got.kind,
        "status": got.status,
    });
    cache_put(&key, &hit);
    map_set(
        &state,
        site.id,
        "details",
        sid,
        json!({
            "at": now_secs(), "title": hit["title"], "lines": hit["lines"],
            "desc": hit["desc"], "year": hit["year"],
            "kind": hit["kind"], "status": hit["status"],
        }),
    );
    crate::onsrc_pick::merge_detail_meta(
        &state,
        site.id,
        sid,
        &got.title,
        &got.desc,
        &got.year,
        &got.kind,
        &got.status,
    );
    decorate_detail(hit, site, sid, &state)
}

pub(super) fn decorate_detail(hit: Value, site: &Site, sid: &str, state: &AppState) -> Value {
    let mut lines: Vec<Line> = hit
        .get("lines")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| {
                    Some(Line {
                        key: v.get("key")?.as_str()?.to_string(),
                        label: v.get("label")?.as_str()?.to_string(),
                        line: v.get("line")?.as_u64()? as u32,
                        count: v.get("count")?.as_u64()? as usize,
                        eps: v
                            .get("eps")?
                            .as_array()?
                            .iter()
                            .map(|e| sites::Ep {
                                no: e.get("no").and_then(Value::as_u64).unwrap_or(0) as u32,
                                label: e
                                    .get("label")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                            })
                            .collect(),
                        vip: v.get("vip").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    /* 旧缓存自愈：老的 `anime_onsrc_map.json` 里可能已把 `1080P` 存成 no:1080。
       读缓存 / 反序列化到这里时统一归一，用户点开即正确，不用手删 data。 */
    for l in &mut lines {
        sites::normalize_line_eps(&mut l.eps);
        l.count = l.eps.len();
    }
    let ordered = order_lines(state, site, lines);
    json!({
        "ok": true, "source": site.id, "sid": sid,
        "title": hit.get("title").cloned().unwrap_or_else(|| json!("")),
        "desc": hit.get("desc").cloned().unwrap_or_else(|| json!("")),
        "year": hit.get("year").cloned().unwrap_or_else(|| json!("")),
        "kind": hit.get("kind").cloned().unwrap_or_else(|| json!("")),
        "status": hit.get("status").cloned().unwrap_or_else(|| json!("")),
        "lines": ordered.iter().map(|l| l.to_json()).collect::<Vec<_>>(),
    })
}

pub(super) async fn resolve(
    state: &AppState,
    site: &Site,
    sid: &str,
    line: &str,
    ep: &str,
) -> Result<PlayAddr, NetErr> {
    let base = base_of(state, site);
    match site.id {
        "girigiri" => {
            let api = if site.api_default.is_empty() {
                base.as_str()
            } else {
                site.api_default
            };
            let url = format!("{api}/api.php/Vod/get_detail?vod_id={sid}");
            let text = net_text(&url, Some(&format!("{base}/")), 15).await?;
            let doc = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
            let parsed = sites::gg_parse_detail(&doc);
            prefill_gg(&base, sid, &parsed, &doc);
            let line_no = line.parse::<u32>().unwrap_or(0);
            let ep_no = ep.trim().parse::<u32>().unwrap_or(0);
            /* 单集线路（剧场版一条 `1080P$url`）：归一后 no 可能从 1080 变 1，
               请求侧若还带着旧号（1080）也要认，只要这条线确实只有 1 集。 */
            let exists = ep_no > 0
                && parsed.lines.iter().any(|l| {
                    l.line == line_no
                        && (l.eps.len() == 1 || l.eps.iter().any(|e| e.no == ep_no))
                });
            if !exists {
                return Err(NetErr::Other(format!(
                    "EP_MISSING：线路 {line_no} 没有第 {ep} 集"
                )));
            }
            let vurl = sites::gg_play_url(&doc, line_no, ep);
            if vurl.is_empty() {
                return Err(NetErr::Other("这条线路没给可解的地址（大概挂了）".into()));
            }
            Ok(PlayAddr {
                vurl,
                referer: format!("{base}/"),
            })
        }
        "akianime" => {
            let url = format!("{base}/bgmplay/{sid}-{line}-{ep}.html");
            let html = net_text(&url, Some(&format!("{base}/")), FETCH_TIMEOUT).await?;
            let vurl = encode_url_path(&sites::aki_parse_play(&html));
            if vurl.is_empty() {
                return Err(NetErr::Other("这条线路没给播放器（大概挂了）".into()));
            }
            Ok(PlayAddr {
                vurl,
                referer: format!("{base}/"),
            })
        }
        "mxdm" => {
            let url = format!("{base}/play/{sid}-{line}-{ep}/");
            let html = net_text(&url, Some(&format!("{base}/")), FETCH_TIMEOUT).await?;
            let vurl = sites::mx_parse_play(&html);
            if vurl.is_empty() {
                return Err(NetErr::Other("这条线路没给播放器（大概挂了）".into()));
            }
            Ok(PlayAddr {
                vurl,
                referer: format!("{base}/"),
            })
        }
        "anime7" => {
            let url = format!("{base}/vod-play/{sid}-{line}-{ep}/");
            let html = net_text(&url, Some(&format!("{base}/")), 18).await?;
            let vurl = sites::a7_parse_play(&html);
            if vurl.is_empty() {
                return Err(NetErr::Other("这条线路没给可解的地址（大概挂了）".into()));
            }
            Ok(PlayAddr {
                vurl,
                referer: format!("{base}/"),
            })
        }
        _ => {
            let play_url = format!("{base}/play/{sid}/{line}/{ep}");
            let html = net_text(&play_url, Some(&format!("{base}/")), FETCH_TIMEOUT).await?;
            let src = sites::age_parse_iframe_src(&html);
            if src.is_empty() {
                return Err(NetErr::Other("这条线路没给播放器（大概挂了）".into()));
            }
            let jx = net_text(&src, Some(&format!("{base}/")), 10).await?;
            let vurl = sites::age_parse_vurl(&jx);
            if vurl.is_empty() {
                return Err(NetErr::Other(
                    "这条线路给的不是 m3u8（大概是加密源，qq / bilibili 这类）—— 换一条".into(),
                ));
            }
            Ok(PlayAddr {
                vurl,
                referer: format!("{base}/"),
            })
        }
    }
}

pub(super) async fn resolve_cached(
    state: &AppState,
    site: &Site,
    sid: &str,
    line: &str,
    ep: &str,
) -> Result<PlayAddr, NetErr> {
    let key = format!(
        "m3u8|{}|{}|{sid}|{line}|{ep}",
        site.id,
        base_of(state, site)
    );
    let ttl = Duration::from_secs(site.ttl_play.max(30));
    if let Some(hit) = cache_get(&key, ttl) {
        return Ok(PlayAddr {
            vurl: hit
                .get("vurl")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            referer: hit
                .get("Referer")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        });
    }
    let got = resolve(state, site, sid, line, ep).await?;
    cache_put(&key, &json!({"vurl": got.vurl, "Referer": got.referer}));
    Ok(got)
}

/// 强制重解析（SRC-04）：跳过 `resolve_cached` 命中，重新走 `resolve` 并用新地址覆盖缓存。
pub(crate) async fn resolve_cached_force(
    state: &AppState,
    site: &Site,
    sid: &str,
    line: &str,
    ep: &str,
) -> Result<PlayAddr, NetErr> {
    let got = resolve(state, site, sid, line, ep).await?;
    let key = format!(
        "m3u8|{}|{}|{sid}|{line}|{ep}",
        site.id,
        base_of(state, site)
    );
    cache_put(&key, &json!({"vurl": got.vurl, "Referer": got.referer}));
    Ok(got)
}

/// 签名过期强刷上下文（relay 收到上游 403/410 时用一次）。
#[derive(Clone)]
pub(crate) struct RefreshCtx {
    state: Arc<AppState>,
    site: &'static Site,
    sid: String,
    line: String,
    ep: String,
}

pub(crate) fn refresh_ctx(
    state: Arc<AppState>,
    site: &'static Site,
    sid: &str,
    line: &str,
    ep: &str,
) -> RefreshCtx {
    RefreshCtx {
        state,
        site,
        sid: sid.to_string(),
        line: line.to_string(),
        ep: ep.to_string(),
    }
}

pub(crate) async fn refresh_url(ctx: &RefreshCtx) -> Result<String, NetErr> {
    let got = resolve_cached_force(&ctx.state, ctx.site, &ctx.sid, &ctx.line, &ctx.ep).await?;
    Ok(got.vurl)
}

pub(super) fn ms_since(t0: Instant) -> i64 {
    t0.elapsed().as_millis() as i64
}

/// 解析出可播地址（带 `resolve_cached` 缓存）—— `play` 与 `play_probe` 共用的前半段。
/// `play_probe` 探过的线路同样落进 `m3u8|...` 缓存，随后正式 `play` 直接命中秒回。
pub(super) async fn resolve_target(
    state: &Arc<AppState>,
    sid: &str,
    line: &str,
    ep: &str,
    source: &str,
) -> Result<(&'static Site, PlayAddr), Value> {
    let (sid, line, ep) = (sid.trim(), line.trim(), ep.trim());
    let Some(site) = pick_site(state, source) else {
        return Err(bad_source(state, source));
    };
    if !(sid_ok(site, sid) && is_digits(line) && is_digits(ep)) {
        return Err(json!({"ok": false, "error": "sid / line / ep 参数不对"}));
    }
    /* SRC-01：ep 必须存在于该线路的 eps[].no，不能拿不存在的集号让后端按位置撞到别的集。
       girigiri 在 resolve() 内复用已拉到的 detail 校验（不额外出网）。 */
    if site.id != "girigiri" {
        let dv = detail(state.clone(), sid, source).await;
        if dv.get("ok").and_then(Value::as_bool) == Some(true) {
            let line_no = line.parse::<u64>().unwrap_or(0);
            let ep_no = ep.parse::<u64>().unwrap_or(0);
            let exists = ep_no > 0
                && dv
                    .get("lines")
                    .and_then(Value::as_array)
                    .is_some_and(|ls| {
                        ls.iter().any(|l| {
                            l.get("line").and_then(Value::as_u64) == Some(line_no)
                                && l.get("eps").and_then(Value::as_array).is_some_and(|es| {
                                    es.iter().any(|e| {
                                        e.get("no").and_then(Value::as_u64) == Some(ep_no)
                                    })
                                })
                        })
                    });
            if !exists {
                return Err(json!({
                    "ok": false, "source": site.id, "code": "EP_MISSING",
                    "error": format!("EP_MISSING：线路 {line} 没有第 {ep} 集"),
                }));
            }
        }
    }
    match resolve_cached(state, site, sid, line, ep).await {
        Ok(g) => Ok((site, g)),
        Err(e) => {
            let why = e.why();
            if why.contains("EP_MISSING") {
                Err(json!({
                    "ok": false, "source": site.id, "code": "EP_MISSING",
                    "error": format!("这一集没解析出播放地址：{why}"),
                }))
            } else {
                Err(json!({
                    "ok": false, "source": site.id,
                    "error": format!("这一集没解析出播放地址：{why}"),
                }))
            }
        }
    }
}

pub async fn play(
    state: Arc<AppState>,
    sid: &str,
    line: &str,
    ep: &str,
    source: &str,
    keep: bool,
) -> Value {
    let t0 = Instant::now();
    let (site, got) = match resolve_target(&state, sid, line, ep, source).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let sess = relay::new_session(site.id, &got.vurl, &got.referer);
    relay::attach_refresh(&sess, refresh_ctx(state.clone(), site, sid.trim(), line.trim(), ep.trim()));
    /* relay 准备与播放器启动并行。只等 300ms 的「明确失败」闸门 ——
       坏列表仍然不会把播放器打开；还在跑的这份被 serve(index) 复用，只拉一次。 */
    relay::start_prepare(&sess);
    let early = relay::wait_prepare(&sess, Duration::from_millis(300)).await;
    if let Some(Err(e)) = &early {
        relay::drop_session(&sess);
        return json!({"ok": false, "source": site.id, "error": e});
    }
    if !keep {
        relay::drop_session(&sess);
    } else {
        crate::onsrc_guard::note_play(&state);
    }
    json!({
        "ok": true, "source": site.id, "token": sess.token,
        "url": format!("{}{}", base_url(&state), relay::entry_path(&sess)),
        /* 准备还没完就先不报广告数：状态条写「无广告」会是假话。 */
        "ads": if early.is_some() { sess.ads().to_json() } else { Value::Null },
        "expiresIn": site.ttl_play,
        "ms": ms_since(t0),
    })
}

/// 轻量解析探测（`probeOnly`）：只复用 `resolve_cached` 解析出地址（结果进缓存，随后正式
/// `play` 直接命中），**不建 relay 会话、不 prepare、不 note_play、不占 Busy 之外的状态**。
/// `height` 只在解析缓存里已有该地址的探测高度时顺手带上，不额外出网拖慢探测。
pub async fn play_probe(
    state: Arc<AppState>,
    sid: &str,
    line: &str,
    ep: &str,
    source: &str,
) -> Value {
    let t0 = Instant::now();
    let (site, got) = match resolve_target(&state, sid, line, ep, source).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let height = probe_height(&state, site, sid, line, ep);
    json!({
        "ok": true, "probe": true, "source": site.id,
        "url": got.vurl, "height": height, "ms": ms_since(t0),
    })
}

/// 已有探测缓存里的画质高度（只读，不出网）；没有就是 0。
fn probe_height(state: &AppState, site: &Site, sid: &str, line: &str, ep: &str) -> u64 {
    let (sid, line, ep) = (sid.trim(), line.trim(), ep.trim());
    if !(sid_ok(site, sid) && is_digits(line) && is_digits(ep)) {
        return 0;
    }
    let ck = probe_key(state, site, sid, line, ep);
    probe_get(state, &ck)
        .and_then(|v| v.get("height").and_then(Value::as_u64))
        .unwrap_or(0)
}

pub(crate) fn fmt_speed(kbps: u64) -> String {
    if kbps >= 1024 {
        format!("{:.1} MB/s", kbps as f64 / 1024.0)
    } else {
        format!("{kbps} KB/s")
    }
}

pub(super) async fn speed_of(sess: &Arc<relay::Session>) -> Option<(u64, f64, u64)> {
    let segs = sess.segs();
    if segs.is_empty() {
        return None;
    }
    let name = segs[segs.len() / 3].clone();
    let url = sess.url_of(&name)?;
    let t0 = Instant::now();
    let mut resp = client()
        .get(&url)
        .header("referer", sess.referer())
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    let mut got = 0usize;
    while got < SPEED_CAP && t0.elapsed() < SPEED_BUDGET {
        match tokio::time::timeout(Duration::from_secs(2), resp.chunk()).await {
            Ok(Ok(Some(buf))) => got += buf.len(),
            _ => break,
        }
    }
    let dt = t0.elapsed().as_secs_f64().max(0.05);
    if got < 8 * 1024 {
        return None;
    }
    Some((
        (got as f64 / 1024.0 / dt) as u64,
        got as f64 / 1048576.0,
        (dt * 1000.0) as u64,
    ))
}

/// 在 `index.m3u8`（`#EXT-X-STREAM-INF` 列表，无 `#EXTINF`）里挑出**实际会播**的那条变体行：
/// 第一个 `#EXT-X-STREAM-INF` 之后的第一条非空非注释行。
/// 与 `onsrc_relay::prepare_inner` 共用本函数，保证上报/探测画质与真实播放变体一致。
pub(crate) fn select_variant_line(txt: &str) -> Option<&str> {
    let mut lines = txt.lines().map(str::trim);
    while let Some(l) = lines.next() {
        if l.starts_with("#EXT-X-STREAM-INF") {
            return lines.find(|x| !x.is_empty() && !x.starts_with('#'));
        }
    }
    None
}

/// 选中变体的本机短名（`.../p1.m3u8` → `p1.m3u8`），供 relay 的 `prepare` 只重写这一条。
pub(crate) fn selected_variant_name(txt: &str) -> Option<String> {
    let sel = select_variant_line(txt)?;
    Some(sel.rsplit('/').next().unwrap_or(sel).to_string())
}

/// 某条 `#EXT-X-STREAM-INF` 行里的 `RESOLUTION=WxH` 高度（没有则 0）。
fn resolution_height(line: &str) -> u64 {
    let Some(i) = line.find("RESOLUTION=") else {
        return 0;
    };
    let rest = &line[i + "RESOLUTION=".len()..];
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != 'x')
        .unwrap_or(rest.len());
    rest[..end]
        .split('x')
        .nth(1)
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0)
}

/// 主列表里被 `select_variant_line` 选中的那条变体对应的 `RESOLUTION` 高度。
pub(super) fn selected_variant_height(txt: &str) -> Option<u64> {
    let mut lines = txt.lines().map(str::trim);
    while let Some(l) = lines.next() {
        if l.starts_with("#EXT-X-STREAM-INF") {
            lines.find(|x| !x.is_empty() && !x.starts_with('#'))?;
            return Some(resolution_height(l));
        }
    }
    None
}

/// 纯函数：从重写后的播放列表文本里取**实际选中变体**的高度（不再盲取所有变体最大值）。
/// 主列表文本判据：含 `#EXT-X-STREAM-INF` 且不含 `#EXTINF`。
pub(super) fn picked_height(texts: &[String]) -> u64 {
    for txt in texts {
        if !txt.contains("#EXTINF") && txt.contains("#EXT-X-STREAM-INF") {
            return selected_variant_height(txt).unwrap_or(0);
        }
    }
    let mut best = 0u64;
    for txt in texts {
        for l in txt.lines().map(str::trim) {
            if l.starts_with("#EXT-X-STREAM-INF") {
                best = best.max(resolution_height(l));
            }
        }
    }
    best
}

pub(super) fn res_of(sess: &Arc<relay::Session>) -> u64 {
    let texts = sess.pl_texts();
    picked_height(&texts)
}

pub(super) fn probe_key(state: &AppState, site: &Site, sid: &str, line: &str, ep: &str) -> String {
    format!(
        "{PB_VER}|{}|{}|{sid}|{line}|{ep}",
        site.id,
        base_of(state, site)
    )
}

pub(super) fn probe_get(state: &AppState, key: &str) -> Option<Value> {
    if let Some(hit) = cache_get(&format!("probe|{key}"), PROBE_TTL) {
        return Some(hit);
    }
    disk_read(probe_cell(), "onsrc_probe.json", state, |doc| {
        let row = doc.get(key)?.clone();
        let ts = row.get("ts").and_then(Value::as_f64).unwrap_or(0.0);
        if now_secs() - ts > PROBE_TTL_DISK.as_secs_f64() {
            return None;
        }
        Some(row)
    })
}

pub(super) fn probe_put(state: &AppState, key: &str, val: &Value) {
    cache_put(&format!("probe|{key}"), val);
    disk_with(probe_cell(), "onsrc_probe.json", state, |doc| {
        let mut row = val.clone();
        if let Some(o) = row.as_object_mut() {
            o.insert("ts".into(), json!(now_secs()));
        }
        doc[key] = row;
        if let Some(obj) = doc.as_object() {
            if obj.len() > 600 {
                let mut keys: Vec<(String, f64)> = obj
                    .iter()
                    .map(|(k, v)| {
                        (
                            k.clone(),
                            v.get("ts").and_then(Value::as_f64).unwrap_or(0.0),
                        )
                    })
                    .collect();
                keys.sort_by(|a, b| a.1.total_cmp(&b.1));
                for (k, _) in keys.into_iter().take(200) {
                    if let Some(o) = doc.as_object_mut() {
                        o.remove(&k);
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const MASTER_480_FIRST: &str = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480\nhttp://127.0.0.1:9/api/anime/onsrc/hls/tok/p1.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhttp://127.0.0.1:9/api/anime/onsrc/hls/tok/p2.m3u8\n";
    const MEDIA_480: &str = "#EXTM3U\n#EXTINF:6.0,\nhttp://127.0.0.1:9/api/anime/onsrc/hls/tok/r0\n";

    #[test]
    fn variant_pick_is_first_stream_inf_not_max() {
        let sel = select_variant_line(MASTER_480_FIRST).expect("选中第一条变体");
        assert!(sel.ends_with("/p1.m3u8"), "{sel}");
        assert_eq!(
            selected_variant_name(MASTER_480_FIRST).as_deref(),
            Some("p1.m3u8")
        );
        assert_eq!(selected_variant_height(MASTER_480_FIRST), Some(480));
        // 媒体列表没有 #EXT-X-STREAM-INF → 不选变体
        assert_eq!(select_variant_line(MEDIA_480), None);
        assert_eq!(selected_variant_name(MEDIA_480), None);
    }

    #[test]
    fn picked_height_matches_selected_variant_not_max() {
        let texts = vec![
            MASTER_480_FIRST.to_string(),
            MEDIA_480.to_string(),
        ];
        // 实际播的是第一条变体（480p），不能报列表里最大的 1080
        assert_eq!(picked_height(&texts), 480);
    }

    #[test]
    fn picked_height_only_master() {
        let texts = vec![MASTER_480_FIRST.to_string()];
        assert_eq!(picked_height(&texts), 480);
    }

    #[test]
    fn picked_height_empty_or_media_is_zero() {
        assert_eq!(picked_height(&[]), 0);
        assert_eq!(picked_height(&[MEDIA_480.to_string()]), 0);
    }
}

