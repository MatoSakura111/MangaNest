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
    let lines: Vec<Line> = hit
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

pub(super) fn ms_since(t0: Instant) -> i64 {
    t0.elapsed().as_millis() as i64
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
    let (sid, line, ep) = (sid.trim(), line.trim(), ep.trim());
    let Some(site) = pick_site(&state, source) else {
        return bad_source(&state, source);
    };
    if !(sid_ok(site, sid) && is_digits(line) && is_digits(ep)) {
        return json!({"ok": false, "error": "sid / line / ep 参数不对"});
    }
    let got = match resolve_cached(&state, site, sid, line, ep).await {
        Ok(g) => g,
        Err(e) => {
            return json!({
                "ok": false, "source": site.id,
                "error": format!("这一集没解析出播放地址：{}", e.why()),
            })
        }
    };
    let sess = relay::new_session(site.id, &got.vurl, &got.referer);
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
        "ms": ms_since(t0),
    })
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

pub(super) fn res_of(sess: &Arc<relay::Session>) -> u64 {
    let mut best = 0u64;
    for txt in sess.pl_texts() {
        let mut start = 0usize;
        while let Some(i) = txt[start..].find("RESOLUTION=") {
            let at = start + i + "RESOLUTION=".len();
            let rest = &txt[at..];
            let end = rest
                .find(|c: char| !c.is_ascii_digit() && c != 'x')
                .unwrap_or(rest.len());
            if let Some(h) = rest[..end]
                .split('x')
                .nth(1)
                .and_then(|s| s.parse::<u64>().ok())
            {
                best = best.max(h);
            }
            start = at;
        }
    }
    best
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

