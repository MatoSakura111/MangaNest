use super::*;

pub async fn probe(
    state: Arc<AppState>,
    sid: &str,
    line: &str,
    ep: &str,
    key: &str,
    source: &str,
) -> Value {
    let (sid, line, ep) = (sid.trim(), line.trim(), ep.trim());
    let Some(site) = pick_site(&state, source) else {
        return bad_source(&state, source);
    };
    if !(sid_ok(site, sid) && is_digits(line) && is_digits(ep)) {
        return json!({"ok": false, "reason": "参数不对"});
    }
    let ck = probe_key(&state, site, sid, line, ep);
    if let Some(hit) = probe_get(&state, &ck) {
        let mut out = hit;
        if let Some(o) = out.as_object_mut() {
            o.insert("cached".into(), json!(true));
        }
        return out;
    }
    let t0 = Instant::now();
    let got = match resolve(&state, site, sid, line, ep).await {
        Ok(g) => g,
        Err(e) => {
            let res = json!({
                "ok": false, "reason": format!("解析不出地址：{}", e.why()),
                "line": line, "ms": ms_since(t0),
            });
            if e.site_level() {
                let mut out = res;
                if let Some(o) = out.as_object_mut() {
                    o.insert("site".into(), json!(true));
                }
                return out;
            }
            probe_put(&state, &ck, &res);
            stats_add(&state, site.id, key_or(line, key), false);
            return res;
        }
    };
    let sess = relay::new_session(site.id, &got.vurl, &got.referer);
    let prepared = relay::prepare(&sess).await;
    let mut res = match prepared {
        Ok(()) => {
            let segs = sess.segs().len();
            let mut r = json!({
                "ok": true,
                "reason": if sess.is_direct() {
                    "直链 MP4 可播".to_string()
                } else {
                    format!("可播 {segs} 段")
                },
                "segs": segs, "line": line,
                "ads": sess.ads().to_json(),
            });
            let h = res_of(&sess);
            if h > 0 {
                r["height"] = json!(h);
            }
            if let Some((kbps, mb, took)) = speed_of(&sess).await {
                r["kbps"] = json!(kbps);
                r["mb"] = json!((mb * 100.0).round() / 100.0);
                r["took"] = json!(took);
                r["reason"] = json!(format!(
                    "可播 {segs} 段 · {}{}",
                    if h > 0 {
                        format!("{h}p · ")
                    } else {
                        String::new()
                    },
                    fmt_speed(kbps)
                ));
            }
            r
        }
        Err(e) => json!({"ok": false, "reason": e, "line": line}),
    };
    relay::drop_session(&sess);
    res["ms"] = json!(ms_since(t0));
    probe_put(&state, &ck, &res);
    let ok = res.get("ok").and_then(Value::as_bool).unwrap_or(false);
    stats_add(&state, site.id, key_or(line, key), ok);
    res
}

pub(super) fn key_or<'a>(line: &'a str, key: &'a str) -> &'a str {
    if key.trim().is_empty() {
        line
    } else {
        key.trim()
    }
}

pub async fn switch(
    state: Arc<AppState>,
    sid: &str,
    ep: &str,
    line: &str,
    source: &str,
    pos: Option<f64>,
) -> Value {
    let (sid, ep) = (sid.trim(), ep.trim());
    let Some(site) = pick_site(&state, source) else {
        return bad_source(&state, source);
    };
    if !(sid_ok(site, sid) && is_digits(ep)) {
        return json!({"ok": false, "error": "sid / ep 参数不对"});
    }
    let t0 = Instant::now();
    // 内嵌桌面模式优先直接读进程内 libmpv 位置（<1ms），不白等已不存在的外部 mpv.exe 命名管道超时。
    let mut embedded_host = false;
    let pos = match pos {
        Some(p) if p > 0.0 => {
            embedded_host = state.host.call("mh_player_state", &[]).is_ok();
            p
        }
        _ => match state.host.call("mh_player_state", &[]) {
            Ok(v) => {
                embedded_host = true;
                v.get("pos")
                    .and_then(Value::as_f64)
                    .filter(|p| p.is_finite() && *p > 0.0)
                    .unwrap_or(0.0)
            }
            Err(_) => player_pos().await,
        },
    };
    let line = line.trim().to_string();
    let cands: Vec<String> = if !line.is_empty() {
        vec![line]
    } else {
        let got = detail(state.clone(), sid, site.id).await;
        if got.get("ok").and_then(Value::as_bool) != Some(true) {
            return json!({
                "ok": false, "source": site.id, "pos": pos,
                "error": got.get("error").cloned().unwrap_or_else(|| json!("拿不到这个源的线路")),
            });
        }
        got.get("lines")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter(|l| l.get("vip").and_then(Value::as_bool) != Some(true))
                    .filter_map(|l| l.get("line").and_then(Value::as_u64))
                    .map(|n| n.to_string())
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut resolved: Option<PlayAddr> = None;
    let mut last: Option<NetErr> = None;
    for ln in &cands {
        match resolve_cached(&state, site, sid, ln, ep).await {
            Ok(g) => {
                resolved = Some(g);
                break;
            }
            Err(e) => last = Some(e),
        }
    }
    let Some(got) = resolved else {
        return json!({
            "ok": false, "source": site.id, "pos": pos,
            "error": format!("换源时没解析出地址：{}", last.map(|e| e.why()).unwrap_or_else(|| "没有可用线路".into())),
        });
    };
    let sess = relay::new_session(site.id, &got.vurl, &got.referer);
    if let Err(e) = relay::prepare(&sess).await {
        relay::drop_session(&sess);
        return json!({"ok": false, "source": site.id, "pos": pos, "error": e});
    }
    relay::prefetch_head(&sess);
    let url = format!("{}{}", base_url(&state), relay::entry_path(&sess));
    let mut seeked = false;
    if pos > 0.0 && !embedded_host {
        seeked = ipc_send(&[
            vec!["loadfile".to_string(), url.clone()],
            vec![
                "seek".to_string(),
                format!("{pos:.3}"),
                "absolute".to_string(),
            ],
        ])
        .await;
    }
    crate::onsrc_guard::note_open(&state);
    json!({
        "ok": true, "source": site.id, "token": sess.token, "url": url,
        "pos": pos, "seeked": seeked, "needOpen": !seeked,
        "ads": sess.ads().to_json(), "ms": ms_since(t0),
    })
}

