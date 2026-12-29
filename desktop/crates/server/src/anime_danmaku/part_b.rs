use super::*;

/// B站接口对完整 Chrome UA 会返回风控 HTML；请求这些接口时用最简单的 UA 更稳。
pub(super) const BILI_PLAIN_UA: &str = "Mozilla/5.0";

fn entry_season_from_names(names: &[&str]) -> Option<u8> {
    names
        .iter()
        .filter_map(|n| mh_core::anime::title::season_normalize(n))
        .max()
}

/// 同基名按季号差降分（而非 68/112 两档）；`None`=未知不得触发 112。
fn bgm_base_score(want: Option<u8>, entry: Option<u8>) -> i32 {
    match (want, entry) {
        (Some(w), Some(e)) if w == e => 112,
        (Some(w), Some(e)) => (112 - 18 * i32::from(w.abs_diff(e))).max(0),
        (Some(w), None) => {
            if w <= 1 { 112 } else { 60 }
        }
        (None, Some(e)) if e <= 1 => 100,
        (None, Some(_)) => 30,
        (None, None) => 100,
    }
}

fn bgm_substr_bonus(want: Option<u8>, entry: Option<u8>) -> i32 {
    match (want, entry) {
        (Some(w), Some(e)) if w == e => 18,
        (Some(w), Some(e)) if w.abs_diff(e) == 1 => 6,
        (Some(w), None) if w <= 1 => 12,
        (None, Some(e)) if e <= 1 => 12,
        (None, None) => 12,
        _ => 0,
    }
}

fn bgm_tie_key(e: &BgmEntry) -> (u64, &str) {
    let id = e.bgm.trim().parse::<u64>().unwrap_or(u64::MAX);
    (id, e.title.as_str())
}

pub(super) fn match_bgm_entry<'a>(entries: &'a [BgmEntry], query: &str) -> Option<&'a BgmEntry> {
    let q_full = norm_key(query);
    let q_base = norm_key(&strip_season_words(query));
    let want_season = mh_core::anime::title::season_normalize(query);
    if q_base.is_empty() {
        return None;
    }
    let mut best: Option<(&BgmEntry, i32)> = None;
    for e in entries {
        let mut names = vec![e.title.as_str()];
        names.extend(e.zh_hans.iter().map(String::as_str));
        names.extend(e.zh_hant.iter().map(String::as_str));
        let entry_season = entry_season_from_names(&names);
        let mut score = 0;
        for n in &names {
            let kn = norm_key(n);
            if kn.is_empty() {
                continue;
            }
            if kn == q_full {
                score = score.max(125);
            } else if norm_key(&strip_season_words(n)) == q_base {
                score = score.max(bgm_base_score(want_season, entry_season));
            } else if (kn.contains(&q_base) || q_base.contains(&kn))
                && kn.chars().count().min(q_base.chars().count()) >= 3
            {
                score = score.max(52 + bgm_substr_bonus(want_season, entry_season));
            }
        }
        if score > 0 {
            score += special_penalty(&e.title, query);
            if !e.bili.is_empty() {
                score += 6;
            }
            if !e.gamer.is_empty() {
                score += 6;
            }
            let better = match best {
                None => true,
                Some((be, bs)) => {
                    score > bs || (score == bs && bgm_tie_key(e) < bgm_tie_key(be))
                }
            };
            if better {
                best = Some((e, score));
            }
        }
    }
    best.filter(|(_, sc)| *sc >= 55).map(|(e, _)| e)
}

pub(super) async fn bili_buvid(client: &reqwest::Client) -> String {
    let now = now_secs_f64();
    if let Some((at, b)) = BILI_BUVID.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        if now - at < 3600.0 && !b.is_empty() {
            return b;
        }
    }
    if let Ok(resp) = client.get("https://api.bilibili.com/x/frontend/finger/spi").send().await {
        if let Some(v) = resp_json(resp).await {
            if let Some(b3) = v.get("data").and_then(|d| d.get("b_3")).and_then(Value::as_str) {
                let b3 = b3.to_string();
                *BILI_BUVID.lock().unwrap_or_else(|e| e.into_inner()) = Some((now, b3.clone()));
                return b3;
            }
        }
    }
    String::new()
}

/// 从标题提取正片集号（支持 `1` / `第1话` / `第 1 集` / `EP1` 等）。
pub(super) fn parse_episode_num_text(t: &str) -> Option<u32> {
    let t = t.trim();
    if let Ok(n) = t.parse::<u32>() {
        return (n > 0).then_some(n);
    }
    let stripped = t
        .trim_start_matches('第')
        .trim_end_matches(['话', '話', '集', '期', '回'])
        .trim();
    if let Ok(n) = stripped.parse::<u32>() {
        return (n > 0).then_some(n);
    }
    let no_di = t.strip_prefix('第').unwrap_or(t);
    let digits: String = no_di.chars().take_while(|c| c.is_ascii_digit()).collect();
    if let Ok(n) = digits.parse::<u32>() {
        if n > 0 {
            return Some(n);
        }
    }
    let low = no_di.to_ascii_lowercase();
    for prefix in ["episode", "ep", "e"] {
        if let Some(rest) = low.strip_prefix(prefix) {
            let digits: String = rest
                .trim_start_matches(|c: char| !c.is_ascii_digit())
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if let Ok(n) = digits.parse::<u32>() {
                if n > 0 {
                    return Some(n);
                }
            }
        }
    }
    None
}

/// SRC-02：按集号精确匹配 cid，不再 `pool.get(ep-1)` 位置回退（缺集/特别篇偏移不得撞集）。
pub(super) fn pick_ep_cid(episodes: &[Value], ep: u32) -> Option<i64> {
    if ep == 0 {
        return None;
    }
    let target = ep;
    let main_eps: Vec<&Value> = episodes
        .iter()
        .filter(|e| {
            let badge = e.get("badge").and_then(Value::as_str).unwrap_or("");
            let long_t = e.get("long_title").and_then(Value::as_str).unwrap_or("");
            !badge.contains("预告") && !long_t.contains("预告") && !badge.contains("PV")
        })
        .collect();
    let pool: Vec<&Value> = if main_eps.is_empty() {
        episodes.iter().collect()
    } else {
        main_eps
    };
    for e in &pool {
        let t = e.get("title").and_then(Value::as_str).unwrap_or("").trim();
        if parse_episode_num_text(t) == Some(target) {
            if let Some(cid) = e.get("cid").and_then(Value::as_i64) {
                return Some(cid);
            }
        }
    }
    None
}

pub(super) async fn fetch_bili_xml_by_cid(
    direct: &reqwest::Client,
    proxy: &reqwest::Client,
    cid: i64,
) -> Vec<DanmakuItem> {
    async fn one(cli: &reqwest::Client, url: &str) -> Vec<DanmakuItem> {
        /* 单次请求限 3 秒：某个域名被墙时连接会一直挂着，不能拖满整个客户端超时。 */
        let sent = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            cli.get(url)
                .header("Referer", "https://www.bilibili.com/")
                .header("User-Agent", BILI_PLAIN_UA)
                .send(),
        )
        .await;
        let Ok(Ok(xresp)) = sent else { return Vec::new() };
        if !xresp.status().is_success() {
            return Vec::new();
        }
        let got = tokio::time::timeout(std::time::Duration::from_secs(3), xresp.bytes()).await;
        let Ok(Ok(bytes)) = got else { return Vec::new() };
        parse_bili_xml(&inflate_maybe(&bytes))
    }
    /* comment.bilibili.com 在部分网络连不上；api 的 list.so 同源且更稳。两个地址并发试，
       谁先回弹幕用谁，避免一个域名被墙把整次请求拖到超时。 */
    let u_api = format!("https://api.bilibili.com/x/v1/dm/list.so?oid={cid}");
    let u_cmt = format!("https://comment.bilibili.com/{cid}.xml");
    for c in [direct, proxy] {
        let (a, b) = tokio::join!(one(c, &u_api), one(c, &u_cmt));
        if !a.is_empty() {
            return a;
        }
        if !b.is_empty() {
            return b;
        }
    }
    Vec::new()
}

pub(super) async fn season_from_media_id(client: &reqwest::Client, media_id: &str) -> String {
    let url = format!("https://api.bilibili.com/pgc/review/user?media_id={media_id}");
    if let Ok(resp) = client
        .get(&url)
        .header("User-Agent", BILI_PLAIN_UA)
        .header("Referer", "https://www.bilibili.com/")
        .send()
        .await
    {
        if let Some(v) = resp_json(resp).await {
            if let Some(sid) = v
                .pointer("/result/media/season_id")
                .and_then(Value::as_i64)
            {
                return sid.to_string();
            }
        }
    }
    /* 风控时 review/user 会回 HTML：改从媒体页 HTML 里抠 season_id（实测稳定）。 */
    static RE_SID: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r#""season_id"\s*:\s*(\d+)"#).ok());
    let page = format!("https://www.bilibili.com/bangumi/media/md{media_id}/");
    if let Ok(resp) = client
        .get(&page)
        .header("User-Agent", UA)
        .header("Referer", "https://www.bilibili.com/")
        .send()
        .await
    {
        if let Ok(html) = resp.text().await {
            if let Some(sid) = RE_SID.as_ref().and_then(|re| re.captures(&html)).and_then(|c| c.get(1)) {
                return sid.as_str().to_string();
            }
        }
    }
    String::new()
}

pub(super) async fn search_bili_pgc_season(
    client: &reqwest::Client,
    query: &str,
) -> String {
    let buvid = bili_buvid(client).await;
    let base = strip_season_words(query);
    let mut kws = vec![query.to_string()];
    if !base.is_empty() && base != query {
        kws.push(base.clone());
    }
    let want_season = mh_core::anime::title::season_normalize(query);
    let q_full = norm_key(query);
    let q_base = norm_key(&base);
    let mut best: Option<(String, i32)> = None;

    for kw in kws {
        let enc = percent_encoding::utf8_percent_encode(&kw, percent_encoding::NON_ALPHANUMERIC);
        let url = format!("https://api.bilibili.com/x/web-interface/search/type?search_type=media_bangumi&keyword={enc}");
        let Ok(resp) = client
            .get(&url)
            .header("Referer", "https://www.bilibili.com/")
            .header("User-Agent", BILI_PLAIN_UA)
            .header("Cookie", format!("buvid3={buvid}"))
            .send()
            .await
        else {
            continue;
        };
        let Some(v) = resp_json(resp).await else { continue };
        let Some(arr) = v.pointer("/data/result").and_then(Value::as_array) else { continue };
        for item in arr.iter().take(12) {
            let Some(sid) = item.get("season_id").and_then(Value::as_i64) else { continue };
            let raw_t = item.get("title").and_then(Value::as_str).unwrap_or("");
            let t = strip_html_tags(raw_t);
            let kt = norm_key(&t);
            let kt_base = norm_key(&strip_season_words(&t));
            let mut sc = 0i32;
            if kt == q_full {
                sc += 80;
            } else if !q_base.is_empty() && kt_base == q_base {
                sc += 60;
            } else if !q_base.is_empty() && (kt.contains(&q_base) || q_base.contains(&kt)) {
                sc += 35;
            } else {
                continue;
            }
            let es = mh_core::anime::title::season_normalize(&t);
            if let (Some(w), Some(e)) = (want_season, es) {
                if w != e && (w > 1 || e > 1) {
                    continue;
                }
            }
            if want_season.is_none() && es.is_some_and(|e| e > 1) {
                continue;
            }
            match (want_season, es) {
                (Some(w), Some(e)) if w == e => sc += 28,
                (Some(_), Some(_)) => sc += 10,
                (None, Some(_)) => sc += 20,
                (Some(1), None) => sc += 18,
                _ => {}
            }
            sc += special_penalty(&t, query);
            if best.as_ref().map(|(_, b)| sc > *b).unwrap_or(true) {
                best = Some((sid.to_string(), sc));
            }
        }
        if best.as_ref().is_some_and(|(_, sc)| *sc >= 75) {
            break;
        }
    }
    best.filter(|(_, sc)| *sc >= 20).map(|(s, _)| s).unwrap_or_default()
}

/// 按 season_id 直取该集弹幕；集号越界 / 条目失效时返回空，调用方回退标题搜索。
pub(super) async fn fetch_bili_season_ep(
    direct: &reqwest::Client,
    proxy: &reqwest::Client,
    sid: &str,
    ep: u32,
) -> Vec<DanmakuItem> {
    let s_url = format!("https://api.bilibili.com/pgc/view/web/season?season_id={sid}");
    for cli in [direct, proxy] {
        let Ok(resp) = cli
            .get(&s_url)
            .header("User-Agent", BILI_PLAIN_UA)
            .header("Referer", "https://www.bilibili.com/")
            .send()
            .await
        else {
            continue;
        };
        let Some(v) = resp_json(resp).await else { continue };
        let Some(eps) = v.pointer("/result/episodes").and_then(Value::as_array) else { continue };
        if let Some(cid) = pick_ep_cid(eps, ep) {
            let items = fetch_bili_xml_by_cid(direct, proxy, cid).await;
            if !items.is_empty() {
                return items;
            }
        }
    }
    Vec::new()
}

/// 返回 `(弹幕, 实际命中的 season_id)`。
/// `direct_sid` 命中时跳过标题搜索；取不到该集（集号越界）时回退按标题搜索，不报硬错误。
pub(super) async fn fetch_bilibili_pgc(
    direct: &reqwest::Client,
    proxy: &reqwest::Client,
    query: &str,
    ep: u32,
    hint_media_id: Option<&str>,
    hint_hk_media_id: Option<&str>,
    direct_sid: Option<&str>,
) -> (Vec<DanmakuItem>, Option<String>) {
    if let Some(sid) = direct_sid.map(str::trim).filter(|s| !s.is_empty()) {
        let items = fetch_bili_season_ep(direct, proxy, sid, ep).await;
        if !items.is_empty() {
            return (items, Some(sid.to_string()));
        }
    }
    let mut sids: Vec<String> = Vec::new();
    for (mid_opt, cli) in [(hint_media_id, direct), (hint_hk_media_id, proxy)] {
        if let Some(mid) = mid_opt.map(str::trim).filter(|s| !s.is_empty()) {
            let sid = season_from_media_id(cli, mid).await;
            if !sid.is_empty() && !sids.contains(&sid) {
                sids.push(sid);
            }
        }
    }
    if sids.is_empty() {
        let sid = search_bili_pgc_season(direct, query).await;
        if !sid.is_empty() {
            sids.push(sid);
        }
    }
    for sid in sids {
        let items = fetch_bili_season_ep(direct, proxy, &sid, ep).await;
        if !items.is_empty() {
            return (items, Some(sid));
        }
    }
    (Vec::new(), None)
}

/// 通过 `ani.gamer.com.tw/animeRef.php?sn={acg_sn}` 的 302 跳转直取 `video_sn`。
pub(super) async fn resolve_bahamut_ref(no_redir: &reqwest::Client, acg_sn: &str) -> i64 {
    let url = format!("https://ani.gamer.com.tw/animeRef.php?sn={acg_sn}");
    let Ok(resp) = no_redir.get(&url).send().await else {
        return 0;
    };
    let loc = resp
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    static RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"animeVideo\.php\?sn=(\d+)").ok());
    RE.as_ref()
        .and_then(|re| re.captures(loc))
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<i64>().ok())
        .unwrap_or(0)
}

/// 巴哈姆特剧集列表可能是多季嵌套数组（`episodes[season-1][]`）：按季取数组并按 episode 精确匹配；
/// 缺集/多季列表不以 `list.get(ep-1)` 或首项回退（SRC-02）。
pub(super) fn pick_bahamut_episode_sn(vdoc: &Value, ep: u32, want_season: Option<u8>) -> Option<i64> {
    if ep == 0 {
        return None;
    }
    let root = vdoc.pointer("/data/anime/episodes")?.as_array()?;
    let first_nested = root.first().is_some_and(|v| v.is_array());
    let list: &[Value] = if first_nested {
        let lists: Vec<&[Value]> = root
            .iter()
            .filter_map(|v| v.as_array().map(|a| a.as_slice()))
            .collect();
        match want_season {
            Some(n) if n >= 1 => *lists.get((n as usize).saturating_sub(1))?,
            _ => *lists.first()?,
        }
    } else {
        root.as_slice()
    };
    let want = ep as i64;
    list.iter()
        .find(|x| {
            x.get("episode")
                .and_then(|v| {
                    v.as_i64()
                        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
                })
                == Some(want)
        })
        .and_then(|x| x.get("videoSn").and_then(Value::as_i64))
}

/// DM-01：打分严格拒跨季；已知异季返回 -1000 供调用方淘汰。
pub(super) fn score_bahamut_hit(
    item: &Value,
    query: &str,
    want_acg: i64,
    want_season: Option<u8>,
) -> i32 {
    let acg = item.get("acg_sn").and_then(Value::as_i64).unwrap_or(0);
    let title = item.get("title").and_then(Value::as_str).unwrap_or("");
    let es = mh_core::anime::title::season_normalize(title);
    if let (Some(w), Some(e)) = (want_season, es) {
        if w != e && (w > 1 || e > 1) {
            return -1000;
        }
    }
    if want_season.is_none() && es.is_some_and(|e| e > 1) {
        return -1000;
    }
    let mut sc = 0i32;
    if want_acg > 0 && acg == want_acg {
        sc += 140;
    }
    match (want_season, es) {
        (Some(w), Some(e)) if w == e => sc += 35,
        (Some(_), Some(_)) => sc += 10,
        (None, Some(_)) => sc += 20,
        (Some(1), None) => sc += 20,
        _ => {}
    }
    sc += special_penalty(title, query);
    sc
}

/// 返回 `(弹幕, 实际命中的 acg_sn)`；只有走 `hint_acg_sn` 直达时才报 acg_sn。
pub(super) async fn fetch_bahamut(
    proxy: &reqwest::Client,
    no_redir: &reqwest::Client,
    query: &str,
    keywords: &[String],
    ep: u32,
    hint_acg_sn: Option<&str>,
) -> (Vec<DanmakuItem>, Option<i64>) {
    let want_acg = hint_acg_sn.and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
    let want_season = mh_core::anime::title::season_normalize(query);
    let mut video_sn: i64 = 0;
    let mut from_hint = false;

    if let Some(acg) = hint_acg_sn.map(str::trim).filter(|s| !s.is_empty()) {
        video_sn = resolve_bahamut_ref(no_redir, acg).await;
        from_hint = video_sn > 0;
    }

    if video_sn <= 0 {
        let mut best: Option<(i64, i32)> = None;
        let mut seen_kw = Vec::new();
        for kw in keywords {
            let q = kw.trim();
            if q.is_empty() || seen_kw.iter().any(|x: &String| x == q) {
                continue;
            }
            seen_kw.push(q.to_string());
            let enc = percent_encoding::utf8_percent_encode(q, percent_encoding::NON_ALPHANUMERIC);
            let url = format!("https://api.gamer.com.tw/mobile_app/anime/v1/search.php?kw={enc}");
            let Ok(resp) = proxy.get(&url).send().await else { continue };
            let Some(v) = resp_json(resp).await else { continue };
            let Some(arr) = v.get("anime").and_then(Value::as_array) else { continue };
            for a in arr.iter().take(12) {
                let Some(vsn) = a.get("video_sn").and_then(Value::as_i64) else { continue };
                let sc = score_bahamut_hit(a, query, want_acg, want_season);
                if sc <= -100 {
                    continue;
                }
                if best.map(|(_, b)| sc > b).unwrap_or(true) {
                    best = Some((vsn, sc));
                }
            }
            if best.is_some_and(|(_, sc)| sc >= 130) {
                break;
            }
        }
        video_sn = best.map(|(v, _)| v).unwrap_or(0);
    }

    if video_sn <= 0 {
        return (Vec::new(), None);
    }
    let v_url = format!("https://api.gamer.com.tw/anime/v1/video.php?videoSn={video_sn}");
    let Ok(vresp) = proxy.get(&v_url).send().await else {
        return (Vec::new(), None);
    };
    let Some(vdoc) = resp_json(vresp).await else {
        return (Vec::new(), None);
    };
    let ep_sn = if vdoc.pointer("/data/anime/episodes").is_some() {
        match pick_bahamut_episode_sn(&vdoc, ep, want_season) {
            Some(sn) => sn,
            None => return (Vec::new(), None),
        }
    } else if ep == 1 {
        video_sn
    } else {
        return (Vec::new(), None);
    };
    let d_url = format!("https://api.gamer.com.tw/anime/v1/danmu.php?videoSn={ep_sn}&geo=TW,HK");
    let Ok(dresp) = proxy.get(&d_url).send().await else {
        return (Vec::new(), None);
    };
    let Some(ddoc) = resp_json(dresp).await else {
        return (Vec::new(), None);
    };
    (
        parse_bahamut_json(&ddoc),
        if from_hint { Some(want_acg) } else { None },
    )
}

pub(super) fn is_ugc_noise_title(title: &str) -> bool {
    let low = title.to_lowercase();
    [
        "实况", "游戏", "解说", "mad", "amv", "ost", "排行", "盘点", "吐槽", "杂谈",
        "reaction", "剪辑", "鬼畜", "翻唱", "试听", "声优", "访谈", "预告", "详评",
        "开箱", "手办", "cos", "op", "ed", "插曲", "bgm", "钢琴", "吉他", "混剪",
    ]
    .iter()
    .any(|k| low.contains(k))
}

pub(super) fn parse_bili_duration_secs(raw: &str) -> u64 {
    let mut total = 0u64;
    for part in raw.trim().split(':') {
        let n = part.trim().parse::<u64>().unwrap_or(0);
        total = total.saturating_mul(60).saturating_add(n);
    }
    total
}

pub(super) fn pick_ugc_page_cid(pages: &[Value], ep: u32, want_season: u32) -> Option<i64> {
    let valid: Vec<&Value> = pages
        .iter()
        .filter(|p| {
            let d = p.get("duration").and_then(Value::as_u64).unwrap_or(0);
            (180..=4500).contains(&d)
        })
        .collect();
    if valid.is_empty() {
        return None;
    }
    let target = ep.max(1);
    if want_season > 1 {
        for p in &valid {
            let name = p.get("part").and_then(Value::as_str).unwrap_or("");
            let (ps, pe) = mh_core::anime::episode_of(name);
            if ps == want_season && pe == target {
                if let Some(cid) = p.get("cid").and_then(Value::as_i64) {
                    return Some(cid);
                }
            }
        }
        // 多季合集按「01」分段（每遇到 01/1 即新的一季）
        let mut cur_s = 0u32;
        let mut last_e = 0u32;
        for p in &valid {
            let name = p.get("part").and_then(Value::as_str).unwrap_or("");
            let (_, pe) = mh_core::anime::episode_of(name);
            if pe == 1 || (pe > 0 && pe < last_e) {
                cur_s += 1;
            }
            if pe > 0 {
                last_e = pe;
            }
            if cur_s == want_season && pe == target {
                if let Some(cid) = p.get("cid").and_then(Value::as_i64) {
                    return Some(cid);
                }
            }
        }
    }
    for p in &valid {
        let name = p.get("part").and_then(Value::as_str).unwrap_or("");
        let (ps, pe) = mh_core::anime::episode_of(name);
        if pe == target && (want_season <= 1 || ps == 0 || ps == want_season) {
            if let Some(cid) = p.get("cid").and_then(Value::as_i64) {
                return Some(cid);
            }
        }
    }
    /* SRC-02：UGC 分 P 无精确集号匹配时返回 None，不再按 valid 下标撞到别的分 P。 */
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bgm_entry(title: &str, id: &str, bili: &str) -> BgmEntry {
        BgmEntry {
            title: title.to_string(),
            zh_hans: vec![],
            zh_hant: vec![],
            bili: bili.to_string(),
            bili_hk: String::new(),
            gamer: String::new(),
            bgm: id.to_string(),
        }
    }

    #[test]
    fn dm01_match_bgm_rejects_cross_season_and_handles_unknown() {
        let entries = vec![
            bgm_entry("某番 第一季", "1", "b1"),
            bgm_entry("某番 第六季", "6", "b6"),
        ];
        assert_eq!(
            match_bgm_entry(&entries, "某番 第六季").map(|e| e.bgm.as_str()),
            Some("6")
        );
        assert_eq!(
            match_bgm_entry(&entries, "某番 Season 6").map(|e| e.bgm.as_str()),
            Some("6")
        );
        assert_eq!(
            match_bgm_entry(&entries, "某番 S06").map(|e| e.bgm.as_str()),
            Some("6")
        );

        let entries2 = vec![
            bgm_entry("某番 第一季", "1", "b1"),
            bgm_entry("某番 第四季", "4", "b4"),
        ];
        assert_eq!(
            match_bgm_entry(&entries2, "某番 Ⅳ").map(|e| e.bgm.as_str()),
            Some("4")
        );

        let entries3 = vec![
            bgm_entry("某番 第一季", "1", "b1"),
            bgm_entry("某番 第二季", "2", "b2"),
        ];
        assert_eq!(
            match_bgm_entry(&entries3, "某番").map(|e| e.bgm.as_str()),
            Some("1"),
            "未写季不得选第二季"
        );

        let entries4 = vec![
            bgm_entry("某番 第二季", "2", "b2"),
            bgm_entry("某番 第六季", "6", "b6"),
        ];
        assert!(
            match_bgm_entry(&entries4, "某番").is_none(),
            "未知季不得让第二/第六季过线"
        );
    }

    #[test]
    fn src02_exact_episode_pick_no_positional_fallback() {
        let eps = vec![
            serde_json::json!({"title": "第1话", "cid": 11}),
            serde_json::json!({"title": "第2话", "cid": 22}),
            serde_json::json!({"title": "第4话", "cid": 44}),
            serde_json::json!({"title": "第5话", "cid": 55}),
        ];
        assert_eq!(pick_ep_cid(&eps, 3), None);
        assert_eq!(pick_ep_cid(&eps, 4), Some(44));
        assert_eq!(pick_ep_cid(&eps, 0), None);
        let pv = vec![
            serde_json::json!({"title": "PV", "badge": "PV", "cid": 9}),
            serde_json::json!({"title": "第1话", "cid": 11}),
        ];
        assert_eq!(pick_ep_cid(&pv, 1), Some(11));
        assert_eq!(pick_ep_cid(&pv, 2), None);

        let vdoc = serde_json::json!({"data":{"anime":{"episodes":[[
            {"episode": 1, "videoSn": 101}, {"episode": 2, "videoSn": 102}
        ],[
            {"episode": 1, "videoSn": 201}, {"episode": 3, "videoSn": 203}
        ]]}}});
        assert_eq!(pick_bahamut_episode_sn(&vdoc, 1, Some(2)), Some(201));
        assert_eq!(pick_bahamut_episode_sn(&vdoc, 2, Some(2)), None);
        assert_eq!(pick_bahamut_episode_sn(&vdoc, 3, Some(2)), Some(203));
        assert_eq!(pick_bahamut_episode_sn(&vdoc, 2, Some(1)), Some(102));

        let pages = vec![
            serde_json::json!({"part":"某番 01","duration":1400,"cid":1}),
            serde_json::json!({"part":"某番 03","duration":1400,"cid":3}),
        ];
        assert_eq!(pick_ugc_page_cid(&pages, 2, 1), None);
        assert_eq!(pick_ugc_page_cid(&pages, 3, 1), Some(3));
    }
}

