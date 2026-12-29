use super::*;
use super::part_c::ep_field_of;

/// 随包发布的预烤弹幕（`web/prebaked/danmaku`，与网页版同一份文件）。
///
/// 命中就立刻返回，不联网、不走匹配；没命中返回 `None`，调用方按原流程联网抓取。
/// 只读本地文件，不改动现有图片/缩略图与网络弹幕链路，纯增量加速。
/// DM-02：预烤别名必须按季校验；有季号时绝不回落裸基名（防 S1 文件冒充 S2/S6）。
/// 支持旧 `alias: {norm_title: file}` 与新 `alias: {base: {season: file}}`。
pub(super) fn prebaked_alias_file(
    alias: &serde_json::Map<String, Value>,
    title: &str,
) -> Option<String> {
    let season = mh_core::anime::title::season_normalize(title);
    let full = norm_key(title);
    let base = norm_key(&strip_season_words(title));
    let file_of = |v: &Value, want: Option<u8>| -> Option<String> {
        if let Some(s) = v.as_str() {
            let s = s.trim();
            return (!s.is_empty()).then(|| s.to_string());
        }
        let obj = v.as_object()?;
        match want {
            Some(n) => obj
                .get(&n.to_string())
                .and_then(Value::as_str)
                .map(str::to_string),
            None => obj
                .get("1")
                .or_else(|| obj.get("default"))
                .and_then(Value::as_str)
                .map(str::to_string),
        }
    };
    match season {
        None => {
            let v = alias.get(&full).or_else(|| alias.get(&base))?;
            file_of(v, None)
        }
        Some(n) => {
            if let Some(v) = alias.get(&full) {
                if mh_core::anime::title::season_normalize(&full).is_some() || v.is_object() {
                    if let Some(f) = file_of(v, Some(n)) {
                        return Some(f);
                    }
                }
            }
            for (k, v) in alias {
                if mh_core::anime::title::season_normalize(k) == Some(n)
                    && norm_key(&strip_season_words(k)) == base
                {
                    if let Some(f) = file_of(v, Some(n)) {
                        return Some(f);
                    }
                }
            }
            if let Some(v) = alias.get(&base) {
                if v.is_object() {
                    if let Some(f) = file_of(v, Some(n)) {
                        return Some(f);
                    }
                }
            }
            None
        }
    }
}

pub(super) fn local_prebaked_danmaku(
    web_root: &Path,
    title: &str,
    ep: u32,
    prefer: &str,
) -> Option<(Vec<Value>, &'static str, i64)> {
    let dir = web_root.join("prebaked").join("danmaku");
    let idx_raw = std::fs::read(dir.join("index.json")).ok()?;
    let idx: Value = serde_json::from_slice(&idx_raw).ok()?;
    let alias = idx.get("alias")?.as_object()?;
    let file = prebaked_alias_file(alias, title)?;
    let doc_raw = std::fs::read(dir.join(file)).ok()?;
    let doc: Value = serde_json::from_slice(&doc_raw).ok()?;
    let pref = prefer.trim().to_lowercase();
    let eps_of = |node: &Value| -> Option<Vec<Value>> {
        let items = node
            .get("eps")
            .and_then(|e| e.get(ep.to_string()))
            .and_then(Value::as_array)?;
        if items.is_empty() { None } else { Some(items.clone()) }
    };

    /* v3 起每个番带 `pools`（按源分桶，不再另存合并 eps）：默认源=auto 按优先级取第一个有该集的池，
       指定某家源就直接取那家的池；这样单独选 B站/巴哈/弹弹play/Animeko 也能秒出。 */
    let pools = doc.get("pools").and_then(Value::as_object);
    if !pref.is_empty() && pref != "auto" {
        if let Some(pools) = pools {
            let pool = pools.get(&pref)?;
            let items = eps_of(pool)?;
            return Some((items, prebaked_label(&pref), json_sid(pool.get("sid"))));
        }
        /* 旧版 v2 预烤只有合并池：来源与偏好一致才可用，否则交给网络流程按偏好抓。 */
        let raw = doc.get("src").and_then(Value::as_str).unwrap_or("");
        let label = prebaked_label(raw);
        if !prebaked_matches_prefer(label, &pref) {
            return None;
        }
        let items = eps_of(&doc)?;
        return Some((items, label, json_sid(doc.get("sid"))));
    }

    if let Some(pools) = pools {
        for key in ["dandan", "bili", "gamer", "animeko"] {
            if let Some(pool) = pools.get(key) {
                if let Some(items) = eps_of(pool) {
                    return Some((items, prebaked_label(key), json_sid(pool.get("sid"))));
                }
            }
        }
        for (key, pool) in pools {
            if let Some(items) = eps_of(pool) {
                return Some((items, prebaked_label(key), json_sid(pool.get("sid"))));
            }
        }
        return None;
    }

    let items = eps_of(&doc)?;
    let raw = doc.get("src").and_then(Value::as_str).unwrap_or("");
    Some((items, prebaked_label(raw), json_sid(doc.get("sid"))))
}

fn json_sid(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        _ => 0,
    }
}

/// 预烤文件 `src` 字段 → 前端显示的源标签。
pub(super) fn prebaked_label(raw: &str) -> &'static str {
    match raw {
        "gamer" => "巴哈(预置)",
        "dandan" => "弹弹play(预置)",
        "animeko" => "Animeko(预置)",
        _ => "B站(预置)",
    }
}

/// 源标签 → 可回传的 `sidSource`。
pub(super) fn sid_source_of_label(label: &str) -> &'static str {
    if label.starts_with("巴哈") {
        "gamer"
    } else if label.starts_with("弹弹") {
        "dandan"
    } else if label.starts_with("Animeko") {
        "animeko"
    } else {
        "bili"
    }
}

/// 用户选了默认弹幕源时，预烤文件的源不匹配就跳过预烤，改走网络按偏好抓。
pub(super) fn prebaked_matches_prefer(label: &str, prefer: &str) -> bool {
    match prefer {
        "" | "auto" => true,
        "gamer" => label.starts_with("巴哈"),
        "dandan" => label.starts_with("弹弹"),
        "animeko" => label.starts_with("Animeko"),
        "bili" => label.starts_with("B站"),
        _ => true,
    }
}

/// 从弹弹play 搜索结果里挑最匹配的一条：先归一化全名相等，再前缀互相包含，最后退回第一条。
/// 与构建期 `prebake_danmaku.mjs` 的匹配口径一致 —— 不能盲取第一条，否则「进击的巨人」会拿到别的季。
pub(super) fn pick_dandan_anime<'a>(animes: &'a [Value], query: &str) -> Option<&'a Value> {
    let target = norm_key(query);
    let title_of = |a: &Value| {
        a.get("animeTitle")
            .and_then(Value::as_str)
            .map(norm_key)
            .unwrap_or_default()
    };
    if !target.is_empty() {
        if let Some(a) = animes.iter().find(|a| title_of(a) == target) {
            return Some(a);
        }
        if let Some(a) = animes.iter().find(|a| {
            let k = title_of(a);
            !k.is_empty() && (k.starts_with(&target) || target.starts_with(&k))
        }) {
            return Some(a);
        }
    }
    animes.first()
}

/// SRC-02：过滤 PV 后按真实集号精确匹配（`ep`/`episodeTitle`），越界/特别篇偏移不回落首集。
pub(super) fn pick_dandan_mirror_episode(eps: &[Value], ep: u32) -> Option<i64> {
    if ep == 0 {
        return None;
    }
    let is_pv = |e: &Value| {
        let t = e.get("episodeTitle").and_then(Value::as_str).unwrap_or("");
        t.contains("PV") || t.contains("预告") || t.contains("預告")
    };
    let main: Vec<&Value> = eps.iter().filter(|e| !is_pv(e)).collect();
    if main.is_empty() {
        return None;
    }
    for e in &main {
        if ep_field_of(e) == Some(ep) {
            return e.get("episodeId").and_then(Value::as_i64);
        }
    }
    for e in &main {
        if ep_field_of(e).is_none() {
            if let Some(n) = e
                .get("episodeTitle")
                .and_then(Value::as_str)
                .and_then(ep_num_from_title)
            {
                if n == ep {
                    return e.get("episodeId").and_then(Value::as_i64);
                }
            }
        }
    }
    let has_any_num = main.iter().any(|e| {
        ep_field_of(e).is_some()
            || e.get("episodeTitle")
                .and_then(Value::as_str)
                .and_then(ep_num_from_title)
                .is_some()
    });
    if has_any_num || main.len() != eps.len() || main.iter().any(|e| ep_looks_special(e)) {
        return None;
    }
    let idx = pick_episode_index(ep, main.len())?;
    main.get(idx)
        .and_then(|e| e.get("episodeId").and_then(Value::as_i64))
}

/// 弹弹play 公开镜像（danmaku-anywhere）：按标题搜番 → 剧集 → 合并弹幕池。
pub(super) async fn fetch_dandan_mirror(
    client: &reqwest::Client,
    query: &str,
    ep: u32,
) -> Vec<DanmakuItem> {
    let mirror = "https://api.danmaku.weeblify.app/ddp/v1?path=";
    let enc = |s: &str| percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string();
    let url1 = format!("{mirror}{}", enc(&format!("/v2/search/anime?keyword={query}")));
    let Ok(r1) = client.get(&url1).send().await else { return Vec::new() };
    let Some(v1) = resp_json(r1).await else { return Vec::new() };
    let Some(animes) = v1.get("animes").and_then(Value::as_array) else {
        return Vec::new();
    };
    let Some(anime) = pick_dandan_anime(animes, query) else {
        return Vec::new();
    };
    let Some(aid) = anime.get("animeId").and_then(Value::as_i64) else { return Vec::new() };
    let url2 = format!("{mirror}{}", enc(&format!("/v2/bangumi/{aid}")));
    let Ok(r2) = client.get(&url2).send().await else { return Vec::new() };
    let Some(v2) = resp_json(r2).await else { return Vec::new() };
    let Some(eps) = v2.pointer("/bangumi/episodes").and_then(Value::as_array) else {
        return Vec::new();
    };
    let Some(eid) = pick_dandan_mirror_episode(eps, ep) else { return Vec::new() };
    let url3 = format!(
        "{mirror}{}",
        enc(&format!("/v2/comment/{eid}?from=0&withRelated=true&chConvert=0"))
    );
    let Ok(r3) = client.get(&url3).send().await else { return Vec::new() };
    let Some(v3) = resp_json(r3).await else { return Vec::new() };
    parse_dandan_json(&v3)
}

/// SRC-02：Animeko 仅 MAIN 列表按 `episodeSort`/`episodeId` 精确匹配，无匹配/越界不回落首集。
pub(super) fn pick_animeko_episode_id(eps: &[Value], ep: u32) -> Option<i64> {
    if ep == 0 {
        return None;
    }
    let main: Vec<&Value> = eps
        .iter()
        .filter(|e| {
            e.get("type")
                .and_then(Value::as_str)
                .map(|t| t == "MAIN")
                .unwrap_or(true)
        })
        .collect();
    if main.is_empty() {
        return None;
    }
    /* 部分服务端 episodeSort 从 0 连续编号：整表确为 0..len-1 时按 sort==ep-1 精确匹配。 */
    let sort_zero = !main.is_empty()
        && main
            .iter()
            .enumerate()
            .all(|(i, e)| e.get("episodeSort").and_then(Value::as_i64) == Some(i as i64));
    if sort_zero {
        let idx = pick_episode_index(ep, main.len())?;
        return main
            .get(idx)
            .and_then(|e| e.get("episodeId").and_then(Value::as_i64));
    }
    let has_explicit = main.iter().any(|e| ep_field_of(e).is_some());
    if has_explicit {
        for e in &main {
            if ep_field_of(e) == Some(ep) {
                return e.get("episodeId").and_then(Value::as_i64);
            }
        }
        return None;
    }
    for e in &main {
        let t = e
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| e.get("name").and_then(Value::as_str))
            .or_else(|| e.get("episodeTitle").and_then(Value::as_str))
            .unwrap_or("");
        if ep_num_from_title(t) == Some(ep) {
            return e.get("episodeId").and_then(Value::as_i64);
        }
    }
    if main.len() != eps.len() || main.iter().any(|e| ep_looks_special(e)) {
        return None;
    }
    let idx = pick_episode_index(ep, main.len())?;
    main.get(idx)
        .and_then(|e| e.get("episodeId").and_then(Value::as_i64))
}

/// Animeko 公益弹幕服务器：Bangumi 条目 id 直取（V2 详情 + V1 弹幕）。
pub(super) async fn fetch_animeko(
    client: &reqwest::Client,
    bgm_id: &str,
    ep: u32,
) -> Vec<DanmakuItem> {
    let id = bgm_id.trim();
    if id.is_empty() {
        return Vec::new();
    }
    const HOSTS: [&str; 4] = [
        "https://danmaku-cn.myani.org",
        "https://api.animeko.org",
        "https://danmaku-global.myani.org",
        "https://s1.animeko.openani.org",
    ];
    for host in HOSTS {
        let Ok(r1) = client.get(format!("{host}/v2/subjects/{id}")).send().await else { continue };
        let Some(v1) = resp_json(r1).await else { continue };
        let Some(eps) = v1.get("episodes").and_then(Value::as_array) else { continue };
        let Some(eid) = pick_animeko_episode_id(eps, ep) else { continue };
        let Ok(r2) = client.get(format!("{host}/v1/danmaku/{eid}")).send().await else { continue };
        let Some(v2) = resp_json(r2).await else { continue };
        let mut out = Vec::new();
        if let Some(list) = v2.get("danmakuList").and_then(Value::as_array) {
            for it in list {
                let Some(info) = it.get("danmakuInfo") else { continue };
                let text = info.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                if text.is_empty() {
                    continue;
                }
                let t = info.get("playTime").and_then(Value::as_f64).unwrap_or(0.0) / 1000.0;
                if !t.is_finite() || t < 0.0 {
                    continue;
                }
                let mode = match info.get("location").and_then(Value::as_str).unwrap_or("") {
                    "TOP" => 5,
                    "BOTTOM" => 4,
                    _ => 1,
                };
                let color = match info.get("color").and_then(Value::as_i64).unwrap_or(-1) {
                    -1 => 0xffffff,
                    c if c >= 0 => c as u32,
                    _ => 0xffffff,
                };
                out.push(DanmakuItem { t, mode, color, text });
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    Vec::new()
}

/// 用户指定的默认源是否真的返回了数据（用于决定要不要再补 B 站合集）。
pub(super) fn prefer_source_hit(prefer: &str, bili: bool, gamer: bool, dandan: bool, animeko: bool) -> bool {
    match prefer {
        "bili" => bili,
        "gamer" => gamer,
        "dandan" => dandan,
        "animeko" => animeko,
        _ => false,
    }
}

/// 按用户选择的默认弹幕源整理结果：指定源有数据就只用它，否则回退聚合全部源。
pub(super) fn collect_by_prefer(
    prefer: &str,
    custom: Vec<DanmakuItem>,
    bili: Vec<DanmakuItem>,
    gamer: Vec<DanmakuItem>,
    dandan: Vec<DanmakuItem>,
    animeko: Vec<DanmakuItem>,
) -> (Vec<String>, Vec<DanmakuItem>) {
    let named = [
        ("dandan", "弹弹play", dandan),
        ("bili", "B站", bili),
        ("gamer", "巴哈", gamer),
        ("animeko", "Animeko", animeko),
    ];
    if !prefer.is_empty() && prefer != "auto" {
        if let Some((_, label, items)) = named.iter().find(|(id, _, _)| *id == prefer) {
            if !items.is_empty() {
                return (vec![format!("{label}({})", items.len())], items.clone());
            }
        }
    }
    let mut sources = Vec::new();
    let mut all = Vec::new();
    if !custom.is_empty() {
        sources.push(format!("自定义库({})", custom.len()));
        all.extend(custom);
    }
    for (_, label, items) in named {
        if !items.is_empty() {
            sources.push(format!("{label}({})", items.len()));
            all.extend(items);
        }
    }
    (sources, all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prebaked_labels_and_source_preference() {
        assert_eq!(prebaked_label("dandan"), "弹弹play(预置)");
        assert_eq!(prebaked_label("animeko"), "Animeko(预置)");
        assert_eq!(prebaked_label("gamer"), "巴哈(预置)");
        assert_eq!(prebaked_label("bili"), "B站(预置)");
        assert_eq!(sid_source_of_label("弹弹play(预置)"), "dandan");
        assert_eq!(sid_source_of_label("Animeko(预置)"), "animeko");
        assert!(prebaked_matches_prefer("弹弹play(预置)", "auto"));
        assert!(prebaked_matches_prefer("弹弹play(预置)", "dandan"));
        assert!(!prebaked_matches_prefer("弹弹play(预置)", "gamer"));
        let mk = |t: &str| vec![DanmakuItem { t: 1.0, mode: 1, color: 0xffffff, text: t.into() }];
        let (srcs, all) = collect_by_prefer("gamer", vec![], mk("b"), mk("g"), mk("d"), vec![]);
        assert_eq!(srcs, vec!["巴哈(1)".to_string()]);
        assert_eq!(all[0].text, "g");
        let (srcs2, all2) = collect_by_prefer("gamer", vec![], mk("b"), vec![], mk("d"), vec![]);
        assert_eq!(srcs2.len(), 2);
        assert_eq!(all2.len(), 2);
    }

    #[test]
    fn prefer_hit_skips_aggregate_fallback() {
        assert!(prefer_source_hit("gamer", true, true, true, true));
        assert!(prefer_source_hit("dandan", false, false, true, false));
        assert!(!prefer_source_hit("gamer", true, false, true, true));
        assert!(!prefer_source_hit("auto", true, true, true, true));
        assert!(!prefer_source_hit("", true, true, true, true));
    }

    #[test]
    fn picks_matching_dandan_anime_before_first_result() {
        let animes = vec![
            json!({"animeId": 1, "animeTitle": "进击的巨人 最终季"}),
            json!({"animeId": 2, "animeTitle": "进击的巨人"}),
            json!({"animeId": 3, "animeTitle": "进击的巨人 剧场版"}),
        ];
        assert_eq!(pick_dandan_anime(&animes, "进击的巨人").unwrap()["animeId"], 2);
        assert_eq!(pick_dandan_anime(&animes, "进击的巨人 最终季").unwrap()["animeId"], 1);
        // 只有前缀相关：取第一条前缀匹配，而不是无关的首条
        let only_prefix = vec![
            json!({"animeId": 10, "animeTitle": "别的番"}),
            json!({"animeId": 11, "animeTitle": "葬送的芙莉莲 第二季"}),
        ];
        assert_eq!(pick_dandan_anime(&only_prefix, "葬送的芙莉莲").unwrap()["animeId"], 11);
        // 完全无匹配时退回第一条
        let none = vec![json!({"animeId": 20, "animeTitle": "完全无关"})];
        assert_eq!(pick_dandan_anime(&none, "不存在").unwrap()["animeId"], 20);
        assert!(pick_dandan_anime(&[], "x").is_none());
    }

    #[test]
    fn local_prebaked_danmaku_hits_alias_and_episode() {
        let dir = std::env::temp_dir().join(format!("mh-dm-pre-{}", std::process::id()));
        let dm = dir.join("prebaked").join("danmaku");
        let _ = std::fs::create_dir_all(&dm);
        std::fs::write(
            dm.join("index.json"),
            serde_json::to_vec(&json!({
                "v": 1,
                "alias": { "葬送的芙莉莲": "400602.json", "葬送的芙莉莲第二季": "515759.json" }
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            dm.join("400602.json"),
            serde_json::to_vec(&json!({
                "v": 1, "title": "葬送的芙莉莲", "src": "bili", "sid": "21087073",
                "eps": { "1": [[1.5, 1, 16777215, "测试弹幕"]] }
            }))
            .unwrap(),
        )
        .unwrap();
        let hit = local_prebaked_danmaku(&dir, "葬送的芙莉莲", 1, "").expect("应命中预置");
        assert_eq!(hit.0.len(), 1);
        assert_eq!(hit.0[0][3], "测试弹幕");
        assert_eq!(hit.1, "B站(预置)");
        assert_eq!(hit.2, 21087073);
        // 旧版 v2 文件：指定了别的默认源就不该用这份合并池
        assert!(local_prebaked_danmaku(&dir, "葬送的芙莉莲", 1, "gamer").is_none());
        assert!(local_prebaked_danmaku(&dir, "葬送的芙莉莲", 1, "bili").is_some());
        // 带季数后缀也能命中索引里的基础名（取决于别名表；这里查不存在的集返回 None）
        assert!(local_prebaked_danmaku(&dir, "葬送的芙莉莲", 99, "").is_none());
        assert!(local_prebaked_danmaku(&dir, "不存在的番", 1, "").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_prebaked_danmaku_picks_source_pool_by_prefer() {
        let dir = std::env::temp_dir().join(format!("mh-dm-pool-{}", std::process::id()));
        let dm = dir.join("prebaked").join("danmaku");
        let _ = std::fs::create_dir_all(&dm);
        std::fs::write(
            dm.join("index.json"),
            serde_json::to_vec(&json!({ "v": 1, "alias": { "芙莉莲": "p1.json" } })).unwrap(),
        )
        .unwrap();
        std::fs::write(
            dm.join("p1.json"),
            serde_json::to_vec(&json!({
                "v": 3, "title": "芙莉莲", "src": "dandan", "sid": "716",
                "pools": {
                    "dandan": { "sid": "716", "eps": { "1": [[1.0, 1, 16777215, "弹弹池"]] } },
                    "gamer": { "sid": "4321", "eps": { "1": [[2.0, 1, 16777215, "巴哈池"]] } }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let auto = local_prebaked_danmaku(&dir, "芙莉莲", 1, "auto").expect("auto 按优先级取池");
        assert_eq!(auto.0[0][3], "弹弹池");
        assert_eq!(auto.1, "弹弹play(预置)");
        assert_eq!(auto.2, 716);
        let gamer = local_prebaked_danmaku(&dir, "芙莉莲", 1, "gamer").expect("gamer 取分源池");
        assert_eq!(gamer.0[0][3], "巴哈池");
        assert_eq!(gamer.1, "巴哈(预置)");
        assert_eq!(gamer.2, 4321);
        let dandan = local_prebaked_danmaku(&dir, "芙莉莲", 1, "dandan").expect("dandan 取分源池");
        assert_eq!(dandan.0[0][3], "弹弹池");
        // 该番没有 bili 池 → 交给网络流程，不能拿合并池冒充
        assert!(local_prebaked_danmaku(&dir, "芙莉莲", 1, "bili").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dm02_local_prebaked_validates_alias_season() {
        let dir = std::env::temp_dir().join(format!("mh-dm-season-{}", std::process::id()));
        let dm = dir.join("prebaked").join("danmaku");
        let _ = std::fs::create_dir_all(&dm);
        std::fs::write(
            dm.join("index.json"),
            serde_json::to_vec(&json!({
                "v": 1,
                "alias": { "某番": "s1.json", "某番第二季": "s2.json" }
            }))
            .unwrap(),
        )
        .unwrap();
        for (file, text) in [("s1.json", "S1"), ("s2.json", "S2")] {
            std::fs::write(
                dm.join(file),
                serde_json::to_vec(&json!({
                    "v": 1, "title": "某番", "src": "bili", "sid": "1",
                    "eps": { "1": [[1.0, 1, 16777215, text]] }
                }))
                .unwrap(),
            )
            .unwrap();
        }
        for title in ["某番 S02", "某番 Season 2", "某番 第二季"] {
            let hit = local_prebaked_danmaku(&dir, title, 1, "").expect("应命中第二季");
            assert_eq!(hit.0[0][3].as_str(), Some("S2"), "{title}");
        }
        assert!(local_prebaked_danmaku(&dir, "某番 第三季", 1, "").is_none());
        assert!(local_prebaked_danmaku(&dir, "某番 Ⅳ", 1, "").is_none());
        let bare = local_prebaked_danmaku(&dir, "某番", 1, "").expect("未写季命中 S1");
        assert_eq!(bare.0[0][3].as_str(), Some("S1"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn src02_mirror_and_animeko_exact_episode_no_first_fallback() {
        let eps = vec![
            json!({"episodeTitle":"PV","episodeId":1}),
            json!({"episodeTitle":"EP1","episodeId":11}),
            json!({"episodeTitle":"EP2","episodeId":12}),
            json!({"episodeTitle":"EP12","episodeId":22}),
        ];
        assert_eq!(pick_dandan_mirror_episode(&eps, 1), Some(11));
        assert_eq!(pick_dandan_mirror_episode(&eps, 12), Some(22));
        assert_eq!(pick_dandan_mirror_episode(&eps, 13), None);
        assert_eq!(pick_dandan_mirror_episode(&eps, 0), None);

        let ak = vec![
            json!({"type":"SP","episodeSort":1,"episodeId":99}),
            json!({"type":"MAIN","episodeSort":1,"episodeId":101}),
            json!({"type":"MAIN","episodeSort":2,"episodeId":102}),
        ];
        assert_eq!(pick_animeko_episode_id(&ak, 1), Some(101));
        assert_eq!(pick_animeko_episode_id(&ak, 2), Some(102));
        assert_eq!(pick_animeko_episode_id(&ak, 3), None);
        assert_eq!(pick_animeko_episode_id(&[], 1), None);

        let zero = vec![
            json!({"type":"MAIN","episodeSort":0,"episodeId":201}),
            json!({"type":"MAIN","episodeSort":1,"episodeId":202}),
        ];
        assert_eq!(pick_animeko_episode_id(&zero, 1), Some(201));
        assert_eq!(pick_animeko_episode_id(&zero, 2), Some(202));
    }
}
