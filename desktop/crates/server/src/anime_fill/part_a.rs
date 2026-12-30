use super::*;

/// 源的固定加成：ACG.RIP 的首发质量最好。
pub(super) const SRC_BONUS: &[(&str, i64)] = &[
    ("acgnx", 60),
    ("comicat", 40),
    ("dmhy", 30),
    ("mikan", 30),
    ("nyaa", 0),
];

/// 只有这三家的 RSS 真带做种数。花园 / 蜜柑的 0 是「未知」，不是「没种」。
pub(super) const SEED_KNOWN: &[&str] = &["acgnx", "comicat", "nyaa"];

/// 中文季数（只到十二，再长的季名用阿拉伯数字）。
pub(super) const CN_NUM: &[(&str, u32)] = &[
    ("一", 1),
    ("二", 2),
    ("三", 3),
    ("四", 4),
    ("五", 5),
    ("六", 6),
    ("七", 7),
    ("八", 8),
    ("九", 9),
    ("十", 10),
    ("十一", 11),
    ("十二", 12),
];

pub(super) const ROMAN: &[(&str, u32)] = &[
    ("Ⅰ", 1),
    ("Ⅱ", 2),
    ("Ⅲ", 3),
    ("Ⅳ", 4),
    ("Ⅴ", 5),
    ("Ⅵ", 6),
    ("Ⅶ", 7),
    ("Ⅷ", 8),
    ("Ⅸ", 9),
    ("Ⅹ", 10),
    ("Ⅺ", 11),
    ("Ⅻ", 12),
];

pub(super) fn title_of(it: &Value) -> &str {
    it.get("title").and_then(Value::as_str).unwrap_or("")
}

pub(super) fn link_of(it: &Value) -> String {
    let t = it
        .get("torrent")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !t.is_empty() {
        return t.to_string();
    }
    it.get("magnet")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

pub(super) fn ep_of_title(t: &str) -> u32 {
    mh_core::anime::episode_of(t).1
}

pub(super) fn seeders_of(it: &Value) -> i64 {
    it.get("seeders")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .min(i64::MAX as u64) as i64
}

/// 同一集多个资源时的排序分。
///
/// 「410 KB/s…希望你能衡量一个画质和下载速度的平衡」——
/// 做种给到 1800 分（约等于两档分辨率），明确报 0 种的扣 800（基本是死种）。
/// 跨档仍然画质优先：4K 300 种 > 1080p 300 种 > 4K 0 种。
pub fn quality(it: &Value) -> i64 {
    let t = title_of(it).to_lowercase();
    let mut q = if t.contains("2160p") || t.contains("4k") || t.contains("3840") {
        4000
    } else if t.contains("1080p") {
        3000
    } else if t.contains("720p") {
        2000
    } else if t.contains("480p") {
        1000
    } else {
        1200
    };
    let src = it.get("src").and_then(Value::as_str).unwrap_or("");
    q += SRC_BONUS
        .iter()
        .find(|(k, _)| *k == src)
        .map(|(_, v)| *v)
        .unwrap_or(0);
    if t.contains("bdrip") || t.contains("bluray") {
        q += 300;
    }
    if t.contains("hevc") || t.contains("x265") || t.contains("10bit") {
        q += 80;
    }
    let seeds = seeders_of(it);
    if seeds > 0 {
        q += seeds.min(150) * 12;
    } else if SEED_KNOWN.contains(&src) {
        q -= 800;
    }
    q
}

/// 「无职转生 第三季」→「无职转生」+ 3；结尾没有季/期词 → (原名, 0)。
///
/// 只剥**结尾**的季词：夹在名字中间的不动，那可能是标题本身。
pub fn bare_query(name: &str) -> (String, u32) {
    static RE: OnceLock<Option<regex::Regex>> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)[\s._~～-]*(?:第\s*(?:0*(\d{1,2})|(十[一二]?|[一二三四五六七八九]))\s*[季期]|(\d{1,2})\s*期|[Ss](\d{1,2})|Season\s*0*(\d{1,2}))\s*$",
        )
        .ok()
    });
    let s = name.trim();
    let Some(re) = re else {
        return (s.to_string(), 0);
    };
    let Some(c) = re.captures(s) else {
        return (s.to_string(), 0);
    };
    let g = (1..=5)
        .find_map(|i| c.get(i).map(|m| m.as_str().to_string()))
        .unwrap_or_default();
    let k = g
        .parse::<u32>()
        .ok()
        .or_else(|| CN_NUM.iter().find(|(n, _)| *n == g).map(|(_, v)| *v))
        .unwrap_or(0);
    let cut = c.get(0).map(|m| m.start()).unwrap_or(s.len());
    (
        s[..cut]
            .trim_matches(|c: char| " ._~-～".contains(c))
            .to_string(),
        k.min(99),
    )
}

/// 标题里**明写**了同一季才算数（裸名第二趟用）。
pub fn same_season(season: u32, title: &str) -> bool {
    if season == 0 {
        return true;
    }
    let t = title.to_lowercase();
    let num = season.to_string();
    let padded = if season < 10 {
        format!("0{season}")
    } else {
        num.clone()
    };
    if t.contains(&format!("第{num}季"))
        || t.contains(&format!("第{num}期"))
        || t.contains(&format!("第{padded}季"))
        || t.contains(&format!("第{padded}期"))
    {
        return true;
    }
    if let Some((cn, _)) = CN_NUM.iter().find(|(_, v)| *v == season) {
        if t.contains(&format!("第{cn}季")) || t.contains(&format!("第{cn}期")) {
            return true;
        }
    }
    if let Some((roman, _)) = ROMAN.iter().find(|(_, v)| *v == season) {
        // ⚠ 罗马数字有小写码位（Ⅱ U+2161 → ⅱ U+2171），`to_lowercase()` 会换掉，
        //   所以原文和小写两种都要认。
        if title.contains(roman) || t.contains(&roman.to_lowercase()) {
            return true;
        }
    }
    if t.contains(&format!("season {num}"))
        || t.contains(&format!("season{num}"))
        || t.contains(&format!("season {padded}"))
        || t.contains(&format!("season{padded}"))
    {
        return true;
    }
    // Sxx 要带边界：别让 S01 命中 S010。同时认 `S2` 和 `S02` 两种写法
    // （字幕组标题里更常见的是不带前导 0 的 `S2`）。
    for pat in [format!("s{padded}"), format!("s{num}")] {
        let bytes = t.as_bytes();
        let mut from = 0usize;
        while let Some(i) = t[from..].find(&pat) {
            let start = from + i;
            let end = start + pat.len();
            let before_ok = start == 0 || !bytes[start - 1].is_ascii_digit();
            let after_ok = end >= bytes.len() || !bytes[end].is_ascii_digit();
            if before_ok && after_ok {
                return true;
            }
            from = end;
        }
    }
    false
}

/// 资源标题明写的季数（认 `S2` / `S02` / `第二季` / `Season 2`；认不出回 0）。
pub(super) fn season_of_title(t: &str) -> u32 {
    let s = mh_core::anime::episode_of(t).0;
    if s > 0 {
        return s;
    }
    (1..=20).find(|n| same_season(*n, t)).unwrap_or(0)
}

/// 这条资源属于不输于本地这一季吗。
///
/// ★ 真机 2026-11-23 抓到的反例：本地要补「葬送的芙莉莲」第 1 集（第一季，名字里
///   没写季），资源页里第一季的老种已经翻不出页，只剩 `Frieren S2 - 01`，
///   按"同集号 + 画质最高"选就把**第二季的第 1 集**下进了第一季目录。
///   所以本地是 `season=0` 时只收季数 ≤1 的资源；本地是第 N 季时只收 N 或没写季的。
pub(super) fn season_fits(local: u32, title: &str) -> bool {
    let s = season_of_title(title);
    if local == 0 {
        s <= 1
    } else {
        s == 0 || s == local
    }
}

pub(super) fn is_pack_title(t: &str) -> bool {
    static RE: OnceLock<Option<regex::Regex>> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"(?i)S\d{2}|\d{2}\s*-\s*\d{2}|全集|合集|BDrip|BD\s*Rip").ok()
    });
    match re {
        Some(re) => re.is_match(t),
        None => {
            let low = t.to_lowercase();
            low.contains("全集") || low.contains("合集") || low.contains("bdrip")
        }
    }
}

#[derive(Clone)]
pub(super) struct Pack {
    pub(super) item: Value,

    /// (集号, 种子内文件下标)
    pub(super) want: Vec<(u32, i64)>,
    /// 已经下好的种子字节（同一次下载既解析又加种，不再重复拉）
    pub(super) blob: Option<Vec<u8>>,
}

pub(super) struct Plan {
    pub(super) singles: Vec<(u32, Vec<Value>)>,
    pub(super) pack: Option<Pack>,
    pub(super) no: Vec<u32>,
}

pub(super) fn plan_covers(plan: &Plan, ep: u32) -> bool {
    plan.singles.iter().any(|(n, _)| *n == ep)
        || plan
            .pack
            .as_ref()
            .is_some_and(|p| p.want.iter().any(|(e, _)| *e == ep))
}

/// 挑一个能盖住 eps 的整季合集：peek 文件列表，只下缺的那几集。
pub(super) async fn pick_pack(state: &AppState, items: &[Value], eps: &[u32], season: u32) -> Option<Pack> {
    let mut cands: Vec<&Value> = items
        .iter()
        .filter(|it| {
            let t = title_of(it);
            !it.get("torrent")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .is_empty()
                && is_pack_title(t)
        })
        .collect();
    cands.retain(|it| season_fits(season, title_of(it)));
    cands.sort_by(|a, b| quality(b).cmp(&quality(a)));
    let cands: Vec<&Value> = cands.into_iter().take(4).collect();

    /* 4 个候选的 .torrent **并发**拉（带统一代理路由，绝不裸连被墙域名）。 */
    let cfg = state.config();
    let route = crate::cloud::proxy::resolve(&mh_core::store::s(cfg.get("httpProxy"))).await;
    let mut set = tokio::task::JoinSet::new();
    for (i, it) in cands.iter().enumerate() {
        let url = it
            .get("torrent")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let px = route.proxy.clone();
        set.spawn(async move { (i, btdl::fetch_torrent_with_proxy(&url, &px).await) });
    }
    let mut blobs: Vec<Option<Vec<u8>>> = cands.iter().map(|_| None).collect();
    while let Some(joined) = set.join_next().await {
        if let Ok((i, blob)) = joined {
            if let Some(slot) = blobs.get_mut(i) {
                *slot = blob;
            }
        }
    }

    for (it, blob) in cands.iter().zip(blobs) {
        let Some(blob) = blob else { continue };
        let pk = btdl::peek_bytes(state, blob.clone()).await;
        if !pk.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let files = pk
            .get("files")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut want: Vec<(u32, i64)> = Vec::new();
        for f in &files {
            let name = f.get("name").and_then(Value::as_str).unwrap_or("");
            let e = ep_of_title(name);
            if eps.contains(&e) {
                if let Some(idx) = f.get("index").and_then(Value::as_i64) {
                    want.push((e, idx));
                }
            }
        }
        if !want.is_empty() {
            return Some(Pack {
                item: (*it).clone(),

                want,
                blob: Some(blob),
            });
        }
    }
    None
}

/// 缺集 → 单集下载候选列表（每集保留画质/做种最高的前 4 条，便于 .torrent 失败时无缝切磁力或换源）。
pub(super) fn pick_singles(
    items: &[Value],
    eps: &[u32],
    local_season: u32,
) -> (Vec<(u32, Vec<Value>)>, Vec<u32>) {
    let mut singles: Vec<(u32, Vec<Value>)> = Vec::new();
    let mut no: Vec<u32> = Vec::new();
    for &n in eps {
        let mut cands: Vec<&Value> = items
            .iter()
            .filter(|it| {
                !link_of(it).is_empty()
                    && ep_of_title(title_of(it)) == n
                    && season_fits(local_season, title_of(it))
            })
            .collect();
        cands.sort_by(|a, b| quality(b).cmp(&quality(a)));
        let top: Vec<Value> = cands.into_iter().take(4).cloned().collect();
        if top.is_empty() {
            no.push(n);
        } else {
            singles.push((n, top));
        }
    }
    (singles, no)
}

/// 尝试为单集依次落地候选：优先经代理下 .torrent 选定单文件；失败立刻切同条磁力，再失败切下一条候选。
pub(super) async fn add_single_episode(
    state: &AppState,
    ep_no: u32,
    cands: &[Value],
    proxy: &str,
    save: &str,
) -> Result<String, String> {
    let mut last_err = String::from("BT 引擎没接住这个种子");
    for it in cands {
        let turl = it.get("torrent").and_then(Value::as_str).unwrap_or("").trim();
        let magnet = it.get("magnet").and_then(Value::as_str).unwrap_or("").trim();
        if !turl.is_empty() {
            if let Some(blob) = btdl::fetch_torrent_with_proxy(turl, proxy).await {
                let mut select: Vec<usize> = Vec::new();
                let pk = btdl::peek_bytes(state, blob.clone()).await;
                if pk.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                    let files = pk.get("files").and_then(Value::as_array).cloned().unwrap_or_default();
                    if let Some(f) = files
                        .iter()
                        .filter(|f| ep_of_title(f.get("name").and_then(Value::as_str).unwrap_or("")) == ep_no)
                        .max_by_key(|f| f.get("size").and_then(Value::as_u64).unwrap_or(0))
                    {
                        if let Some(i) = f.get("index").and_then(Value::as_u64) {
                            select.push(i as usize);
                        }
                    }
                }
                let only = if select.is_empty() { None } else { Some(select) };
                let r = btdl::add_bytes(state, blob, save, only).await;
                if r.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                    return Ok(r.get("hash").and_then(Value::as_str).unwrap_or("").to_string());
                }
                if let Some(e) = r.get("error").and_then(Value::as_str) {
                    last_err = e.to_string();
                }
            } else {
                last_err = format!("{} 种子下载超时", mh_core::paths::host_of(turl));
            }
        }
        // .torrent 拉不到或加种失败：立刻用同条自带磁力补位，不再把失效 HTTP 链接丢进 librqbit 死等。
        if magnet.starts_with("magnet:") {
            let r = btdl::add_link(state, magnet, save, None).await;
            if r.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                return Ok(r.get("hash").and_then(Value::as_str).unwrap_or("").to_string());
            }
            if let Some(e) = r.get("error").and_then(Value::as_str) {
                last_err = e.to_string();
            }
        }
    }
    Err(last_err)
}

/// 把计划交给内置 BT 引擎。返回 (新增集数, 模式, hashes, 是否命中已在跑的同 hash)。
///
/// `added` 只数「这次真的新交给引擎的集」：同批重复 hash 或任务列表里已在跑的 hash
/// 不再重复计数（引擎本身也可能把重复 hash 当已有任务返回 ok）。
pub(super) async fn run_plan(
    state: &AppState,
    plan: &Plan,
    save: &str,
) -> Result<(u32, String, Vec<String>, bool), String> {
    let cfg = state.config();
    let route = crate::cloud::proxy::resolve(&mh_core::store::s(cfg.get("httpProxy"))).await;
    let mut added = 0u32;
    let mut hashes: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let inflight = inflight_hashes(state).await;
    let mut dup = false;
    let mut last_err = String::new();
    for (n, cands) in &plan.singles {
        match add_single_episode(state, *n, cands, &route.proxy, save).await {
            Ok(h) => {
                let h = h.trim().to_string();
                if !h.is_empty() && !seen.insert(h.clone()) {
                    dup = true;
                } else if !h.is_empty() && inflight.contains(&h) {
                    dup = true;
                    seen.remove(&h);
                } else {
                    added += 1;
                }
                if !h.is_empty() && hashes.iter().all(|x| x != &h) {
                    hashes.push(h);
                }
            }
            Err(e) => last_err = e,
        }
    }
    if let Some(p) = &plan.pack {
        let idx: Vec<usize> = p.want.iter().map(|(_, i)| *i as usize).collect();
        let r = match &p.blob {
            Some(b) => btdl::add_bytes(state, b.clone(), save, Some(idx)).await,
            None => {
                let fallback = p
                    .item
                    .get("magnet")
                    .and_then(Value::as_str)
                    .filter(|m| m.starts_with("magnet:"))
                    .or_else(|| p.item.get("torrent").and_then(Value::as_str))
                    .unwrap_or("");
                btdl::add_link(state, fallback, save, Some(idx)).await
            }
        };
        if !r.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            if added == 0 {
                return Err(r
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("BT 引擎没接住这个种子")
                    .to_string());
            }
        } else {
            let h = r
                .get("hash")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let dup_now = !h.is_empty() && (seen.contains(&h) || inflight.contains(&h));
            if !dup_now {
                added += p.want.len() as u32;
            } else {
                dup = true;
            }
            if !h.is_empty() && hashes.iter().all(|x| x != &h) {
                hashes.push(h);
            }
        }
    }
    if added == 0 && !dup {
        return Err(if last_err.is_empty() {
            "没找到能下的资源".into()
        } else {
            last_err
        });
    }
    let mode = if plan.pack.is_some() && plan.singles.is_empty() {
        "pack"
    } else if plan.pack.is_none() {
        "single"
    } else {
        "mixed"
    };
    Ok((added, mode.to_string(), hashes, dup))
}

/// 当前引擎任务列表里已有的 hash 集合（引擎未启动/查询失败 → 空集，不阻塞加种）。
pub(super) async fn inflight_hashes(state: &AppState) -> std::collections::HashSet<String> {
    let list = btdl::tasks(state, 2000).await;
    list.get("items")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|t| t.get("hash").and_then(Value::as_str))
                .map(|h| h.trim().to_lowercase())
                .filter(|h| !h.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

