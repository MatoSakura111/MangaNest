use super::*;

/// 当官方 PGC 番剧与巴哈均未命中时（如无版权老番：水星领航员 / 命运石之门），
/// 回退检索 B站多P动画全集（过滤实况/解说/MAD，按分P时长与集号精准取 XML）。
pub(super) async fn fetch_bilibili_ugc_fallback(
    direct: &reqwest::Client,
    proxy: &reqwest::Client,
    query: &str,
    ep: u32,
) -> Vec<DanmakuItem> {
    let base = strip_season_words(query);
    let q_base = norm_key(&base);
    if q_base.chars().count() < 2 {
        return Vec::new();
    }
    let want_season = season_of(query);
    let buvid = bili_buvid(direct).await;
    let kw = format!("{base} 全集");
    let enc = percent_encoding::utf8_percent_encode(&kw, percent_encoding::NON_ALPHANUMERIC);
    let url = format!("https://api.bilibili.com/x/web-interface/search/type?search_type=video&order=dm&keyword={enc}");
    let Ok(resp) = direct
        .get(&url)
        .header("Referer", "https://www.bilibili.com/")
        .header("Cookie", format!("buvid3={buvid}"))
        .send()
        .await
    else {
        return Vec::new();
    };
    let Some(v) = resp_json(resp).await else {
        return Vec::new();
    };
    let Some(arr) = v.pointer("/data/result").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut cands: Vec<(String, i64)> = Vec::new();
    for it in arr.iter().take(15) {
        let bvid = it.get("bvid").and_then(Value::as_str).unwrap_or("").trim();
        if bvid.is_empty() {
            continue;
        }
        let title = strip_html_tags(it.get("title").and_then(Value::as_str).unwrap_or(""));
        if is_ugc_noise_title(&title) || !norm_key(&title).contains(&q_base) {
            continue;
        }
        let dur_s = parse_bili_duration_secs(it.get("duration").and_then(Value::as_str).unwrap_or(""));
        let dm_cnt = it.get("video_review").and_then(Value::as_i64).unwrap_or(0);
        if dur_s < 900 || dm_cnt < 5 {
            continue;
        }
        let mut sc = dm_cnt.min(50000);
        if want_season > 1 && season_of(&title) == want_season {
            sc += 20000;
        }
        cands.push((bvid.to_string(), sc));
    }
    cands.sort_by(|a, b| b.1.cmp(&a.1));

    for (bvid, _) in cands.into_iter().take(3) {
        let pl_url = format!("https://api.bilibili.com/x/player/pagelist?bvid={bvid}");
        let Ok(pr) = direct.get(&pl_url).send().await else { continue };
        let Some(pdoc) = resp_json(pr).await else { continue };
        let Some(pages) = pdoc.get("data").and_then(Value::as_array) else { continue };
        if let Some(cid) = pick_ugc_page_cid(pages, ep, want_season) {
            let items = fetch_bili_xml_by_cid(direct, proxy, cid).await;
            if items.len() >= 10 {
                return items;
            }
        }
    }
    Vec::new()
}

pub(super) async fn fetch_custom_dandan(
    client: &reqwest::Client,
    base: &str,
    app_id: &str,
    app_secret: &str,
    query: &str,
    ep: u32,
) -> Vec<DanmakuItem> {
    let base = base.trim().trim_end_matches('/');
    if base.is_empty() {
        return Vec::new();
    }
    let sign = |req: reqwest::RequestBuilder, path: &str| -> reqwest::RequestBuilder {
        if app_id.is_empty() || app_secret.is_empty() {
            return req;
        }
        let ts = now_secs_f64() as i64;
        let raw = format!("{app_id}{ts}{path}{app_secret}");
        let sig = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(raw.as_bytes()));
        req.header("X-AppId", app_id)
            .header("X-Timestamp", ts.to_string())
            .header("X-Signature", sig)
    };
    let enc = percent_encoding::utf8_percent_encode(query, percent_encoding::NON_ALPHANUMERIC);
    let path1 = "/api/v2/search/episodes";
    let url1 = format!("{base}{path1}?anime={enc}&episode={ep}");
    let Ok(r1) = sign(client.get(&url1), path1).send().await else {
        return Vec::new();
    };
    let Some(v1) = resp_json(r1).await else {
        return Vec::new();
    };
    let ep_id = v1
        .get("animes")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(|a| a.get("episodes"))
        .and_then(Value::as_array)
        .and_then(|eps| {
            let idx = (ep.max(1) as usize).saturating_sub(1);
            eps.get(idx).or_else(|| eps.first())
        })
        .and_then(|e| e.get("episodeId"))
        .and_then(Value::as_i64);
    let Some(eid) = ep_id else {
        return Vec::new();
    };
    let path2 = format!("/api/v2/comment/{eid}");
    let url2 = format!("{base}{path2}?withRelated=true");
    let Ok(r2) = sign(client.get(&url2), &path2).send().await else {
        return Vec::new();
    };
    let Some(v2) = resp_json(r2).await else {
        return Vec::new();
    };
    parse_dandan_json(&v2)
}

/// 弹幕缓存维度：自定义接口 + 默认源偏好 + 记住的 sid 直达。
/// 任一维度不同结果都可能不同，必须分桶，否则旧缓存会串到新偏好上。
pub(super) fn danmaku_cache_tag(prefer: &str, custom_base: &str, src: &str, direct_id: Option<&str>) -> String {
    let prefer_tag = if prefer.is_empty() || prefer == "auto" {
        String::new()
    } else {
        format!("|prefer:{prefer}")
    };
    let direct_tag = match (src, direct_id) {
        ("bili" | "gamer", Some(id)) if !id.is_empty() => format!("|direct:{src}:{id}"),
        _ => String::new(),
    };
    format!("{custom_base}{prefer_tag}{direct_tag}")
}

pub(super) fn cache_file_for(data_dir: &Path, title: &str, ep: u32, custom: &str) -> PathBuf {
    let key = format!("v2|{}|{}|{}", norm_key(title), ep, custom.trim());
    let mut h = Sha256::new();
    h.update(key.as_bytes());
    let hex = format!("{:x}", h.finalize());
    data_dir.join("cache").join("danmaku").join(format!("{}.json", &hex[..24]))
}

pub(super) fn build_bahamut_keywords(matched: Option<&BgmEntry>, title: &str) -> Vec<String> {
    let mut kws = Vec::new();
    if let Some(m) = matched {
        for tw in &m.zh_hant {
            kws.push(tw.clone());
            let b = strip_season_words(tw);
            if !b.is_empty() && b != *tw {
                kws.push(b);
            }
        }
        if !m.title.is_empty() {
            kws.push(m.title.clone());
        }
    }
    kws.push(title.to_string());
    let base_title = strip_season_words(title);
    if !base_title.is_empty() && base_title != title {
        kws.push(base_title);
    }
    kws
}

/// `sid` + `source` 组合出能直接命中的源 ID（bili = season_id，gamer = acg_sn）。
/// 其余源（自定义弹幕网关）没有可核实的直达接口，照旧走标题搜索。
pub(super) fn direct_id_of(source: &str, sid: i64) -> Option<String> {
    if sid <= 0 {
        return None;
    }
    match source {
        "bili" | "gamer" => Some(sid.to_string()),
        _ => None,
    }
}

/// 集号：优先 `ep` 参数，其次番名 / 文件名里的集号。
pub(super) fn ep_of(q: &HashMap<String, String>, raw_title: &str, video_path: &str) -> u32 {
    q.get("ep")
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|&n| n > 0)
        .unwrap_or_else(|| {
            let (_, e) = mh_core::anime::episode_of(raw_title);
            if e > 0 {
                e
            } else {
                let (_, pe) = mh_core::anime::episode_of(video_path);
                if pe > 0 { pe } else { 1 }
            }
        })
}

/// 命中未过期的缓存（且确实有弹幕）就整份回；`force` 时一律现拉。
pub(super) fn cached_danmaku(cpath: &Path, force: bool) -> Option<Value> {
    if force {
        return None;
    }
    let md = std::fs::metadata(cpath).ok()?;
    let fresh = md
        .modified()
        .ok()
        .and_then(|t| t.elapsed().ok())
        .map(|d| d.as_secs_f64() < CACHE_TTL_SECS)
        .unwrap_or(false);
    if !fresh {
        return None;
    }
    let v = serde_json::from_str::<Value>(&std::fs::read_to_string(cpath).ok()?).ok()?;
    (v.get("count").and_then(Value::as_u64).unwrap_or(0) > 0).then_some(v)
}

/// 合并去重、拼响应；有弹幕才落缓存。
pub(super) fn danmaku_doc(
    title: &str,
    ep: u32,
    sources: Vec<String>,
    all: Vec<DanmakuItem>,
    sid: i64,
    sid_src: &str,
    cpath: &Path,
) -> Value {
    let packed = merge_items(all);
    let count = packed.len();
    let doc = json!({
        "ok": true,
        "source": if sources.is_empty() { "未匹配到弹幕".to_string() } else { sources.join(" + ") },
        "count": count,
        "ep": ep,
        "title": title,
        "sid": sid,
        "sidSource": sid_src,
        "items": packed,
    });
    if count > 0 {
        if let Ok(bytes) = serde_json::to_vec(&doc) {
            let _ = atomic_bytes(cpath, &bytes);
        }
    }
    doc
}

/// 五个弹幕源并发抓取，每个源单独限时 8 秒：某个源被墙/风控时不能把整次请求拖到 40 秒以上；
/// 超时的源按空结果处理，其余正常返回的源照常聚合/回退。
#[allow(clippy::too_many_arguments)]
async fn fetch_all_sources(
    direct: &reqwest::Client,
    proxy_cli: &reqwest::Client,
    no_redir_cli: &reqwest::Client,
    title: &str,
    ep: u32,
    bili_hints: (Option<&str>, Option<&str>, Option<&str>),
    gamer_args: (&[String], Option<&str>),
    custom_args: (&str, &str, &str),
    bgm_id: &str,
) -> (
    (Vec<DanmakuItem>, Option<String>),
    (Vec<DanmakuItem>, Option<i64>),
    Vec<DanmakuItem>,
    Vec<DanmakuItem>,
    Vec<DanmakuItem>,
) {
    let tmo = std::time::Duration::from_secs(8);
    let (bili_hint, bili_hk_hint, direct_bili) = bili_hints;
    let (gamer_kws, gamer_hint) = gamer_args;
    let (custom_base, app_id, app_secret) = custom_args;
    tokio::join!(
        async { tokio::time::timeout(tmo, fetch_bilibili_pgc(direct, proxy_cli, title, ep, bili_hint, bili_hk_hint, direct_bili)).await.unwrap_or((Vec::new(), None)) },
        async { tokio::time::timeout(tmo, fetch_bahamut(proxy_cli, no_redir_cli, title, gamer_kws, ep, gamer_hint)).await.unwrap_or((Vec::new(), None)) },
        async { tokio::time::timeout(tmo, fetch_custom_dandan(proxy_cli, custom_base, app_id, app_secret, title, ep)).await.unwrap_or_default() },
        async { tokio::time::timeout(tmo, fetch_dandan_mirror(proxy_cli, title, ep)).await.unwrap_or_default() },
        async { tokio::time::timeout(tmo, fetch_animeko(proxy_cli, bgm_id, ep)).await.unwrap_or_default() },
    )
}

/// `GET /api/anime/danmaku?title=...&ep=1&path=...&force=0[&sid=...&source=bili|gamer]`
pub async fn get_danmaku(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let raw_title = q.get("title").cloned().unwrap_or_default();
    let video_path = q.get("path").cloned().unwrap_or_default();
    let force = q.get("force").map(|v| v == "1").unwrap_or(false);
    let dm_sid = q
        .get("sid")
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(0);
    let dm_src = q.get("source").map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let prefer = q.get("prefer").map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let direct_id = direct_id_of(&dm_src, dm_sid);
    let ep = ep_of(&q, &raw_title, &video_path);
    let title = clean_series_title(&raw_title);
    if title.is_empty() && video_path.is_empty() {
        return axum::Json(json!({"ok": false, "error": "缺少番名参数"})).into_response();
    }

    if let Some((src, items)) = try_local_sidecar(&video_path) {
        let packed = merge_items(items);
        return axum::Json(json!({
            "ok": true, "source": src, "count": packed.len(),
            "ep": ep, "title": title, "items": packed,
        }))
        .into_response();
    }

    let cfg = state.config();
    let configured_proxy = mh_core::store::s(cfg.get("httpProxy"));
    let custom_base = mh_core::store::s(cfg.get("danmakuApiBase"));
    let app_id = mh_core::store::s(cfg.get("danmakuAppId"));
    let app_secret = mh_core::store::s(cfg.get("danmakuAppSecret"));

    /* 指定了默认源就单独缓存：不同源的弹幕池不一样，不能互相串。
       记住的 sid 直达（source+sid）与按标题搜索/聚合结果也不同，缓存同样要分开 ——
       否则先缓存的聚合结果会把后续带 sid 的直达请求挡掉。 */
    let cache_tag = danmaku_cache_tag(&prefer, &custom_base, &dm_src, direct_id.as_deref());
    let cpath = cache_file_for(&state.data_dir, &title, ep, &cache_tag);
    if let Some(v) = cached_danmaku(&cpath, force) {
        return axum::Json(v).into_response();
    }

    /* 预烤弹幕（随包附带，与网页版同一份）：按默认源偏好取对应分源池，命中直接秒出、不联网；
       未命中走原网络流程。 */
    if !force {
        if let Some((items, src, sid)) = local_prebaked_danmaku(&state.web_root, &title, ep, &prefer) {
            return axum::Json(json!({
                "ok": true,
                "source": src,
                "count": items.len(),
                "ep": ep,
                "title": title,
                "sid": sid,
                "sidSource": sid_source_of_label(src),
                "items": items,
            }))
            .into_response();
        }
    }

    // 使用统一代理探路（自动识别 Clash 7890 / v2ray / 设置页 httpProxy），绝不踩 Windows 死注册表端口。
    let route = crate::cloud::proxy::resolve(&configured_proxy).await;
    let direct = DIRECT_HTTP.clone();
    let proxy_cli = build_client(&route.proxy, true);
    let no_redir_cli = build_client(&route.proxy, false);

    let bgm_entries = ensure_bgm_index(&state.data_dir, &proxy_cli, &direct).await;
    let matched = match_bgm_entry(&bgm_entries, &title);
    let bili_hint = matched.map(|m| m.bili.as_str()).filter(|s| !s.is_empty());
    let bili_hk_hint = matched.map(|m| m.bili_hk.as_str()).filter(|s| !s.is_empty());
    /* 记住的 sid 优先于 bangumi-data 的映射：用户手动匹配过的那一条才是他要的。 */
    let direct_bili = if dm_src == "bili" { direct_id.as_deref() } else { None };
    let direct_gamer = if dm_src == "gamer" { direct_id.as_deref() } else { None };
    let gamer_hint = direct_gamer
        .or_else(|| matched.map(|m| m.gamer.as_str()).filter(|s| !s.is_empty()));
    let gamer_kws = build_bahamut_keywords(matched, &title);

    let bgm_id = matched.map(|m| m.bgm.as_str()).unwrap_or("");
    let hints = (bili_hint, bili_hk_hint, direct_bili);
    let ((bili_res, bili_sid), (gamer_res, gamer_sn), custom_res, dandan_res, animeko_res) =
        fetch_all_sources(&direct, &proxy_cli, &no_redir_cli, &title, ep, hints,
            (&gamer_kws, gamer_hint), (&custom_base, &app_id, &app_secret), bgm_id).await;

    /* 用户指定了默认源且该源真的命中：后续不再用 B 站合集补条（否则偏好源条数少时仍被混入 B 站）。 */
    let prefer_hit = prefer_source_hit(&prefer, !bili_res.is_empty(), !gamer_res.is_empty(),
        !dandan_res.is_empty(), !animeko_res.is_empty());
    let (mut sources, mut all) = collect_by_prefer(
        &prefer,
        custom_res,
        bili_res,
        gamer_res,
        dandan_res,
        animeko_res,
    );

    // 官方源未命中或条数极少时，补查 B站多P全集（覆盖水星领航员/命运石之门等无版权经典番）。
    if !prefer_hit && all.len() < 30 {
        let ugc_res = tokio::time::timeout(
            std::time::Duration::from_secs(6),
            fetch_bilibili_ugc_fallback(&direct, &proxy_cli, &title, ep),
        )
        .await
        .unwrap_or_default();
        if !ugc_res.is_empty() {
            sources.push(format!("B站合集({})", ugc_res.len()));
            all.extend(ugc_res);
        }
    }

    /* 报出这次真正命中的源 ID：前端据此按番记住，下一集直接跳过标题搜索。 */
    let (sid_out, sid_src) = match (bili_sid, gamer_sn) {
        (Some(s), _) => (s.parse::<i64>().unwrap_or(0), "bili"),
        (None, Some(a)) => (a, "gamer"),
        _ => (0, ""),
    };
    axum::Json(danmaku_doc(&title, ep, sources, all, sid_out, sid_src, &cpath)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_tag_separates_prefer_and_direct_sid() {
        let base = danmaku_cache_tag("", "", "", None);
        let with_prefer = danmaku_cache_tag("gamer", "", "", None);
        let with_sid = danmaku_cache_tag("", "", "bili", Some("21087073"));
        let with_sid_auto = danmaku_cache_tag("auto", "", "bili", Some("21087073"));
        assert_eq!(base, "");
        assert_ne!(with_prefer, base);
        assert_ne!(with_sid, base);
        assert_eq!(with_sid, with_sid_auto, "auto 与空偏好同桶");
        // 非直达源（dandan/animeko）不参与 direct 分桶
        assert_eq!(danmaku_cache_tag("", "", "dandan", Some("123")), "");
    }

    #[test]
    fn cleans_titles_and_parses_seasons() {
        assert_eq!(clean_series_title("水星领航员 · 第 5 话"), "水星领航员");
        assert_eq!(clean_series_title("无职转生 第三季 [bgm-123]"), "无职转生 第三季");
        assert_eq!(season_of("无职转生 第三季"), 3);
        assert_eq!(season_of("Frieren Season 2"), 2);
        assert_eq!(season_of("無職轉生Ⅱ"), 2);
    }

    #[test]
    fn parses_bili_bahamut_dandan_and_merges() {
        let xml = r#"<?xml version="1.0"?><i><d p="10.25,1,25,16777215,0,0,a,1">哈哈 &amp; 好甜</d><d p="2.5,5,25,16711680,0,0,b,2">前排</d></i>"#;
        let b = parse_bili_xml(xml);
        assert_eq!(b.len(), 2);
        assert_eq!(b[0].text, "哈哈 & 好甜");

        let g = parse_bahamut_json(&json!({"data":{"danmu":[{"time":26,"position":0,"color":"#FFFFFF","text":"前排"},{"time":50,"position":2,"color":"#FDE53D","text":"底部"}]}}));
        assert_eq!(g.len(), 2);
        assert_eq!(g[1].mode, 4);

        let d = parse_dandan_json(&json!({"comments":[{"p":"1.0,1,65280,u","m":"开场"}]}));
        assert_eq!(d.len(), 1);

        let mut all = Vec::new();
        all.extend(b);
        all.extend(g);
        all.extend(d);
        let merged = merge_items(all);
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[0][3], "开场");
    }

    #[test]
    fn penalizes_dub_and_movie_when_not_requested() {
        assert!(special_penalty("葬送的芙莉莲 中配版", "葬送的芙莉莲") < 0);
        assert!(special_penalty("鏈鋸人 總集篇", "电锯人") < 0);
        assert_eq!(special_penalty("剧场版 电锯人 蕾塞篇", "剧场版 电锯人"), 0);
    }

    #[test]
    fn ugc_page_picker_handles_multi_season_and_filters_short_clips() {
        let pages = vec![
            json!({"page": 1, "part": "OP", "duration": 90, "cid": 1}),
            json!({"page": 2, "part": "ARIA 01", "duration": 1460, "cid": 101}),
            json!({"page": 3, "part": "ARIA 02", "duration": 1460, "cid": 102}),
            json!({"page": 4, "part": "ARIA 01", "duration": 1460, "cid": 201}),
            json!({"page": 5, "part": "ARIA 02", "duration": 1460, "cid": 202}),
        ];
        assert_eq!(pick_ugc_page_cid(&pages, 1, 1), Some(101));
        assert_eq!(pick_ugc_page_cid(&pages, 2, 2), Some(202));
    }

    #[test]
    fn direct_id_only_accepts_sources_that_can_skip_search() {
        assert_eq!(direct_id_of("bili", 400602).as_deref(), Some("400602"));
        assert_eq!(direct_id_of("gamer", 12345).as_deref(), Some("12345"));
        assert_eq!(direct_id_of("dandan", 400602), None);
        assert_eq!(direct_id_of("bili", 0), None);
        assert_eq!(direct_id_of("", 400602), None);
    }
}

