use super::*;

pub(super) const PAT_VURL: &str = r"var\s+Vurl\s*=\s*'([^']+)'";

pub(super) static RX_VURL_DQ: Rx = Rx::new();

pub(super) const PAT_VURL_DQ: &str = r#"var\s+Vurl\s*=\s*"([^"]+)""#;

pub fn age_parse_iframe_src(html: &str) -> String {
    RX_IFRAME
        .caps(PAT_IFRAME, html)
        .and_then(|c| c.get(1).map(|m| m.as_str().replace("&amp;", "&")))
        .unwrap_or_default()
}

/// 解析页里那句 `var Vurl = '…'`。
///
/// 只认 http(s)。qq / bilibili 这几家的播放页吐的是一个 120 位 hex token（不是地址），
/// 以前原样喂给中继 → 播放器拿到 502 后一秒闪退、什么都不说。
pub fn age_parse_vurl(html: &str) -> String {
    let got = RX_VURL
        .caps(PAT_VURL, html)
        .or_else(|| RX_VURL_DQ.caps(PAT_VURL_DQ, html))
        .and_then(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
        .unwrap_or_default();
    if is_http(&got) {
        got
    } else {
        String::new()
    }
}

pub(super) fn is_http(u: &str) -> bool {
    let l = u.to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

/// 仅接受 m3u8 或 .mp4 直链，与 Web 端 `decodeA7PlayUrl` 口径一致。
pub(super) fn is_playable_stream(u: &str) -> bool {
    if !is_http(u) {
        return false;
    }
    let l = u.to_ascii_lowercase();
    if l.contains("m3u8") {
        return true;
    }
    let path = l.split(['?', '#']).next().unwrap_or("");
    path.ends_with(".mp4")
}

pub(super) static RX_A7_CARD: Rx = Rx::new();

pub(super) const PAT_A7_CARD: &str = concat!(
    r#"<a class="hl-item-thumb[^"]*"\s+href="(/vod-detail/(\d+)/)"\s+title="([^"]*)""#,
    r#"(?:[^>]*)data-original="([^"]*)""#
);

pub(super) static RX_A7_CARD_ANY: Rx = Rx::new();

pub(super) const PAT_A7_CARD_ANY: &str = concat!(
    r#"href="/vod-detail/(\d+)/"\s+title="([^"]*)""#,
    r#"(?:[^>]*)data-original="([^"]*)""#
);

pub(super) static RX_A7_EP: Rx = Rx::new();

pub(super) const PAT_A7_EP: &str = r#"href="(/vod-play/(\d+)-(\d+)-(\d+)/)"[^>]*>\s*([^<]{0,24}?)\s*<"#;

pub(super) static RX_A7_TITLE: Rx = Rx::new();

pub(super) const PAT_A7_TITLE: &str = r"(?s)<title[^>]*>(.*?)</title>";

pub(super) static RX_A7_DETAIL_TAIL: Rx = Rx::new();

pub(super) const PAT_A7_DETAIL_TAIL: &str = r"\s*[-—|]\s*详情页.*$";

pub(super) static RX_A7_BRAND_TAIL: Rx = Rx::new();

pub(super) const PAT_A7_BRAND_TAIL: &str = r"\s*[-—|]\s*Anime7.*$";

/// Anime7 搜索结果页 → 条目。
///
/// 卡片有两种写法（列表页和搜索页的 class 不完全一样），两种都试；
/// 封面是 `data-original`（懒加载原图），不要拿占位图。
pub fn a7_parse_search(html: &str) -> Vec<SearchItem> {
    let mut out: Vec<SearchItem> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut push = |sid: &str, title: &str, cover: &str| {
        if sid.is_empty() || seen.iter().any(|x| x == sid) {
            return;
        }
        seen.push(sid.to_string());
        out.push(SearchItem {
            sid: sid.to_string(),
            title: plain(title),
            cover: cover.replace("&amp;", "&"),
            ..Default::default()
        });
    };
    for c in RX_A7_CARD.all(PAT_A7_CARD, html) {
        let (Some(sid), Some(title), Some(cover)) = (c.get(2), c.get(3), c.get(4)) else {
            continue;
        };
        push(sid.as_str(), title.as_str(), cover.as_str());
    }
    for c in RX_A7_CARD_ANY.all(PAT_A7_CARD_ANY, html) {
        let (Some(sid), Some(title), Some(cover)) = (c.get(1), c.get(2), c.get(3)) else {
            continue;
        };
        push(sid.as_str(), title.as_str(), cover.as_str());
    }
    out
}

/// Anime7 详情页 → 标题 + 线路。集号就是 URL 里的 nid，不需要认标题。
pub fn a7_parse_detail(html: &str) -> Detail {
    let mut title = RX_A7_TITLE
        .caps(PAT_A7_TITLE, html)
        .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
        .unwrap_or_default();
    title = RX_A7_DETAIL_TAIL.sub(PAT_A7_DETAIL_TAIL, &title, "");
    title = RX_A7_BRAND_TAIL.sub(PAT_A7_BRAND_TAIL, &title, "");
    title = title.trim().trim_matches(['《', '》']).trim().to_string();

    // 线路号 → (集号 → 标签)。同一个 href 在页面上会出现好几次（列表 + tab），去重。
    let mut by_line: BTreeMap<u32, BTreeMap<u32, String>> = BTreeMap::new();
    for c in RX_A7_EP.all(PAT_A7_EP, html) {
        let (Some(line), Some(nid)) = (c.get(3), c.get(4)) else {
            continue;
        };
        let (Ok(line), Ok(no)) = (line.as_str().parse::<u32>(), nid.as_str().parse::<u32>()) else {
            continue;
        };
        let lab = c.get(5).map(|m| plain(m.as_str())).unwrap_or_default();
        by_line
            .entry(line)
            .or_default()
            .entry(no)
            .or_insert_with(|| {
                if lab.is_empty() {
                    format!("第 {no} 集")
                } else {
                    lab
                }
            });
    }
    let lines = by_line
        .into_iter()
        .map(|(line, eps)| {
            let eps: Vec<Ep> = eps
                .into_iter()
                .map(|(no, label)| Ep { no, label })
                .collect();
            Line {
                key: line.to_string(),
                label: format!("线路{line}"),
                line,
                count: eps.len(),
                eps,
                vip: false,
            }
        })
        .collect();
    Detail {
        title,
        lines,
        desc: html_meta_desc(html),
        ..Detail::default()
    }
}

pub(super) static RX_A7_PLAYER: Rx = Rx::new();

pub(super) const PAT_A7_PLAYER: &str = r"(?s)player_aa\w*\s*=\s*(\{.*?\})\s*</script>";

pub(super) static RX_A7_PLAYER2: Rx = Rx::new();

pub(super) const PAT_A7_PLAYER2: &str = r"(?s)player_aa\w*\s*=\s*(\{.*?\})\s*;";

/// `player_aaaa` 里的 url → 真正的 m3u8。
///
/// ★ 这家的值是 **base64(百分号编码)**：先 base64 解出 `%68%74%74%70…`，
///   再 unquote 才是 `https://…`。少解一层就会把一坨字母丢给中继，
///   表现是"解析出来了但播不了"，很难查。
pub fn a7_decode_play_url(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if is_http(s) {
        return if is_playable_stream(s) {
            s.to_string()
        } else {
            String::new()
        };
    }
    let Some(blob) = b64_decode(s) else {
        return String::new();
    };
    let text = String::from_utf8_lossy(&blob);
    let got = percent_encoding::percent_decode_str(&text)
        .decode_utf8_lossy()
        .to_string();
    /* 只认真的 m3u8 / .mp4：源站改成第三方解析/VIP 源之后，这里会解出
       `https://vip.dytt-cinema.com/20` 这种非播放列表地址，丢给中继只会
       拉回一页 HTML，表现成"能解析但播不了"。 */
    if is_playable_stream(&got) {
        got
    } else {
        String::new()
    }
}

/// 宽松 base64：允许缺 padding（站方给的值常常不带 `=`）。
pub(super) fn b64_decode(s: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let eng = base64::engine::general_purpose::STANDARD;
    if let Ok(v) = eng.decode(s) {
        return Some(v);
    }
    let mut padded = s.to_string();
    while padded.len() % 4 != 0 {
        padded.push('=');
    }
    eng.decode(padded).ok()
}

/// 播放页 → 真实地址。
pub fn a7_parse_play(html: &str) -> String {
    let Some(cap) = RX_A7_PLAYER
        .caps(PAT_A7_PLAYER, html)
        .or_else(|| RX_A7_PLAYER2.caps(PAT_A7_PLAYER2, html))
    else {
        return String::new();
    };
    let Some(json_text) = cap.get(1).map(|m| m.as_str()) else {
        return String::new();
    };
    let Ok(doc) = serde_json::from_str::<Value>(json_text) else {
        return String::new();
    };
    let raw = doc.get("url").and_then(Value::as_str).unwrap_or("");
    a7_decode_play_url(raw)
}

/// 取字符串里的第一段连续数字（集号标签 `01` / `第01集` 都吃）。
pub(super) fn first_u32(s: &str) -> Option<u32> {
    let mut cur = String::new();
    for c in s.chars() {
        if c.is_ascii_digit() {
            cur.push(c);
        } else if !cur.is_empty() {
            break;
        }
    }
    cur.parse::<u32>().ok()
}

/// girigiri 搜索 JSON → 条目。`info.rows` 是苹果 CMS 的字段口径。
pub fn gg_parse_search(doc: &Value) -> Vec<SearchItem> {
    let Some(rows) = doc
        .get("info")
        .and_then(|v| v.get("rows"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    rows.iter()
        .filter_map(|r| {
            let sid = match r.get("vod_id") {
                Some(Value::Number(n)) => n.as_u64().map(|x| x.to_string())?,
                Some(Value::String(s)) => s.trim().to_string(),
                _ => return None,
            };
            if sid.is_empty() {
                return None;
            }
            Some(SearchItem {
                sid,
                title: r
                    .get("vod_name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                cover: r
                    .get("vod_pic")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                year: r
                    .get("vod_year")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                kind: r
                    .get("vod_class")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                status: r
                    .get("vod_remarks")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                desc: take_chars(
                    r.get("vod_blurb").and_then(Value::as_str).unwrap_or(""),
                    160,
                )
                .to_string(),
                ..Default::default()
            })
        })
        .collect()
}

/// 标签里**真正代表集号**的数字：纯画质标签（`1080P` / `4K`…）返回 `None`，
/// 避免把「1080P」里的 1080 当成集号。
pub(super) fn label_ep_no(lab: &str) -> Option<u32> {
    if looks_resolution_label(lab) {
        return None;
    }
    first_u32(lab)
}

/// `01$url#02$url` 里按集号取 URL；仅当整组标签全无数字时按顺序回退。
/// 有数字标签时只做精确匹配，找不到返回空串（宁缺不错，绝不按位置撞到别的集）。
///
/// 单集线路（大量剧场版就是一条 `1080P$url`）：只有这一个地址，无论请求几号都给它。
pub(super) fn gg_pick(group: &str, no: u32) -> String {
    if no == 0 {
        return String::new();
    }
    let parts: Vec<(&str, &str)> = group
        .split('#')
        .filter_map(|p| p.split_once('$').map(|(l, u)| (l.trim(), u.trim())))
        .collect();
    if parts.len() == 1 {
        return parts[0].1.to_string();
    }
    let any_numbered = parts.iter().any(|(lab, _)| label_ep_no(lab).is_some());
    if any_numbered {
        for (lab, url) in &parts {
            if label_ep_no(lab) == Some(no) {
                return (*url).to_string();
            }
        }
        return String::new();
    }
    parts
        .get((no as usize).saturating_sub(1))
        .map(|(_, u)| (*u).to_string())
        .unwrap_or_default()
}

/// girigiri 详情 JSON → 标题 + 线路（`vod_play_url` 直接是 MP4，不再走播放页）。
pub fn gg_parse_detail(doc: &Value) -> Detail {
    let Some(info) = doc.get("info") else {
        return Detail::default();
    };
    let title = info
        .get("vod_name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let from: Vec<&str> = info
        .get("vod_play_from")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split("$$$")
        .map(str::trim)
        .collect();
    let groups: Vec<&str> = info
        .get("vod_play_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split("$$$")
        .collect();
    let mut lines = Vec::new();
    for (i, group) in groups.iter().enumerate() {
        let mut eps = Vec::new();
        for part in group.split('#') {
            let Some((lab, url)) = part.split_once('$') else {
                continue;
            };
            if url.trim().is_empty() {
                continue;
            }
            // 非数字标签（SP/OVA/剧场版/PV）不再拿“当前第几个”当集号与真集撞号。
            let no = first_u32(lab).unwrap_or(0);
            let label = if lab.trim().is_empty() {
                if no > 0 { format!("第 {no} 集") } else { String::new() }
            } else {
                lab.trim().to_string()
            };
            eps.push(Ep { no, label });
        }
        if eps.is_empty() {
            continue;
        }
        // 纯画质标签（`1080P` 等）里的数字不是集号：单集归 1、多集按顺序兜底，
        // 否则剧场版会被解析成「第 1080 集」。
        normalize_line_eps(&mut eps);
        let key = from.get(i).copied().unwrap_or("");
        let label = match key {
            "chs" => "简中".to_string(),
            "cht" => "繁中".to_string(),
            "" => format!("线路{}", i + 1),
            other => other.to_string(),
        };
        lines.push(Line {
            key: key.to_string(),
            label,
            line: (i + 1) as u32,
            count: eps.len(),
            eps,
            vip: false,
        });
    }
    let year = info
        .get("vod_year")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let kind = info
        .get("vod_class")
        .or_else(|| info.get("type_name"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let status = info
        .get("vod_remarks")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let raw_desc = info
        .get("vod_blurb")
        .and_then(Value::as_str)
        .map(plain)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            info.get("vod_content")
                .and_then(Value::as_str)
                .map(plain)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();
    let desc = take_chars(&raw_desc, 220).to_string();
    Detail { title, lines, desc, year, kind, status }
}

/// girigiri 详情 JSON → 指定线路/集的 MP4 直链。
pub fn gg_play_url(doc: &Value, line: u32, ep: &str) -> String {
    let Some(info) = doc.get("info") else {
        return String::new();
    };
    let groups: Vec<&str> = info
        .get("vod_play_url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split("$$$")
        .collect();
    let Some(group) = groups.get(line.saturating_sub(1) as usize) else {
        return String::new();
    };
    let Ok(no) = ep.trim().parse::<u32>() else {
        return String::new();
    };
    if no == 0 {
        return String::new();
    }
    gg_pick(group, no)
}

pub(super) static RX_AKI_SID: Rx = Rx::new();

pub(super) const PAT_AKI_SID: &str = r#"href="/bgmdetail/([A-Za-z0-9]+)\.html""#;

pub(super) static RX_AKI_TITLE: Rx = Rx::new();

pub(super) const PAT_AKI_TITLE: &str = r"(?s)<h3[^>]*>(.*?)</h3>";

pub(super) static RX_AKI_COVER: Rx = Rx::new();

pub(super) const PAT_AKI_COVER: &str = r#"data-src="([^"]+)""#;

pub(super) const PAT_AKI_CARD: &str = r#"<div class="vod-detail style-detail"#;

pub(super) fn join_abs(base: &str, u: &str) -> String {
    let u = u.trim();
    if u.is_empty() {
        return String::new();
    }
    if u.starts_with("http://") || u.starts_with("https://") {
        return u.to_string();
    }
    if let Some(rest) = u.strip_prefix("//") {
        return format!("https://{rest}");
    }
    if u.starts_with('/') {
        return format!("{}{}", base.trim_end_matches('/'), u);
    }
    format!("{}/{}", base.trim_end_matches('/'), u.trim_start_matches("./"))
}

/// 从封面域名反推源 id（老记录没有 `source` 字段时用）。
///
/// 在线番是「哪一个源」这件事以前没存，详情页只能写死 AGE；而封面域名本来
/// 就带源特征（girigirilove / b-cdn / dcc3 …），拿它补一次就够了。
pub fn source_of_cover(url: &str) -> String {
    if url.trim().is_empty() {
        return String::new();
    }
    SITES
        .iter()
        .find(|s| cover_host_ok(s, url))
        .map(|s| s.id.to_string())
        .unwrap_or_default()
}

pub(super) fn cover_host_ok(site: &Site, url: &str) -> bool {
    let rest = match url.find("://") {
        Some(i) => &url[i + 3..],
        None => return false,
    };
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let host = rest[..end].split(':').next().unwrap_or("").to_ascii_lowercase();
    site.cover_hosts.iter().any(|h| {
        let h = h.to_ascii_lowercase();
        let suffix = h.strip_prefix('.').unwrap_or(&h);
        host == suffix || host.ends_with(&format!(".{suffix}"))
    })
}

/// 搜索结果封面统一绝对化 + 域名白名单校验；白名单外置空（宁缺不错）。
pub(crate) fn normalize_cover(site: &Site, base: &str, cover: &str) -> String {
    let u = join_abs(base, cover);
    if u.is_empty() || !cover_host_ok(site, &u) {
        String::new()
    } else {
        u
    }
}

/// Aki 搜索页 → 条目。卡片块里同时有 `/bgmdetail/{sid}.html`、标题、封面。
pub fn aki_parse_search(html: &str, base: &str) -> Vec<SearchItem> {
    let mut out = Vec::new();
    for chunk in html.split(PAT_AKI_CARD).skip(1) {
        let block = take_chars(chunk, 10000);
        let Some(sid) = RX_AKI_SID
            .caps(PAT_AKI_SID, block)
            .and_then(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
        else {
            continue;
        };
        if sid.is_empty() {
            continue;
        }
        let title = RX_AKI_TITLE
            .caps(PAT_AKI_TITLE, block)
            .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
            .unwrap_or_default();
        let cover = RX_AKI_COVER
            .caps(PAT_AKI_COVER, block)
            .and_then(|c| c.get(1).map(|m| join_abs(base, &m.as_str().replace("&amp;", "&"))))
            .unwrap_or_default();
        out.push(SearchItem {
            sid,
            title,
            cover,
            ..Default::default()
        });
    }
    out
}

pub(super) static RX_AKI_EP: Rx = Rx::new();

pub(super) const PAT_AKI_EP: &str =
    r#"(?s)href="/bgmplay/([A-Za-z0-9]+)-(\d+)-(\d+)\.html"[^>]*>(.*?)</a>"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn src01_girigiri_special_label_and_missing_episode() {
        let doc = serde_json::json!({
            "info": {
                "vod_name": "某番",
                "vod_play_from": "chs",
                "vod_play_url": "1$a#2$b#SP$c#3$d"
            }
        });
        let d = gg_parse_detail(&doc);
        assert_eq!(d.lines.len(), 1);
        let eps = &d.lines[0].eps;
        assert_eq!(eps.iter().filter(|e| e.no == 3).count(), 1, "SP 不得与第 3 集撞号");
        assert_eq!(eps.iter().find(|e| e.label == "SP").map(|e| e.no), Some(0));
        assert_eq!(gg_pick("1$a#2$b#4$c#5$d", 3), "", "缺失集号不得按位置撞到 u4");
        assert_eq!(gg_pick("1$a#2$b#4$c#5$d", 4), "c");
        assert_eq!(gg_pick("1$a#2$b#SP$c#3$d", 3), "d");
        assert_eq!(gg_pick("a$u1#b$u2", 2), "u2", "全无数字标签才允许顺序回退");
        assert_eq!(gg_pick("1$a#2$b", 0), "");
        assert_eq!(gg_play_url(&doc, 1, "4"), "");
        assert_eq!(gg_play_url(&doc, 1, "3"), "d");
        assert_eq!(gg_parse_detail(&doc).lines[0].eps.iter().filter(|e| e.no == 0).count(), 1);
    }

    #[test]
    fn gg_single_ep_resolution_label_not_episode() {
        // 剧场版：一条线只有一个 "1080P$url"
        let doc = serde_json::json!({
            "info": {
                "vod_name": "某剧场版",
                "vod_play_from": "chs",
                "vod_play_url": "1080P$https://cdn/x.mp4"
            }
        });
        let d = gg_parse_detail(&doc);
        assert_eq!(d.lines.len(), 1);
        let eps = &d.lines[0].eps;
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].no, 1, "1080P 不能解析成第 1080 集");
        assert_eq!(eps[0].label, "1080P", "画质标签要保留，供前端展示画质");
        // 归一后单集线路仍能取到唯一地址
        assert_eq!(gg_play_url(&doc, 1, "1"), "https://cdn/x.mp4");
        assert_eq!(gg_play_url(&doc, 1, "1080"), "https://cdn/x.mp4", "旧号 1080 也该认单集线路");
    }

    #[test]
    fn gg_multi_ep_normal_numbers_still_ok() {
        let doc = serde_json::json!({
            "info": {
                "vod_name": "某番",
                "vod_play_from": "chs",
                "vod_play_url": "第1集$a#第2集$b#03$c"
            }
        });
        let d = gg_parse_detail(&doc);
        let nos: Vec<u32> = d.lines[0].eps.iter().map(|e| e.no).collect();
        assert_eq!(nos, vec![1, 2, 3]);
    }

    #[test]
    fn gg_multi_ep_quality_label_index_fallback() {
        // 多集里混进纯画质标签（无有效集号数字）：按线路内顺序兜底，且不撞真集号
        let doc = serde_json::json!({
            "info": {
                "vod_name": "某番",
                "vod_play_from": "chs",
                "vod_play_url": "1080P$a#720P$b#第3集$c"
            }
        });
        let d = gg_parse_detail(&doc);
        let nos: Vec<u32> = d.lines[0].eps.iter().map(|e| e.no).collect();
        assert_eq!(nos, vec![1, 2, 3], "纯画质标签按线路内顺序兜底");
    }

    #[test]
    fn normalize_old_cache_resolution_no_to_one() {
        // 旧缓存自愈：老数据 no:1080 / label:"1080P" 读时归一到 1
        let mut eps = vec![Ep { no: 1080, label: "1080P".to_string() }];
        normalize_line_eps(&mut eps);
        assert_eq!(eps[0].no, 1, "单集分辨率误判归 1，且保留画质标签");
        assert_eq!(eps[0].label, "1080P");
        // 正常多集不受影响（尤其第 4/8 集不能被误判成分辨率）
        let mut eps2 = vec![
            Ep { no: 1, label: "第1集".to_string() },
            Ep { no: 2, label: "第2集".to_string() },
            Ep { no: 4, label: "第4集".to_string() },
        ];
        normalize_line_eps(&mut eps2);
        assert_eq!(eps2.iter().map(|e| e.no).collect::<Vec<_>>(), vec![1, 2, 4]);
    }
}

