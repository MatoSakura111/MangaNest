use super::*;

pub(super) static RX_AKI_NAME: Rx = Rx::new();

pub(super) const PAT_AKI_NAME: &str = r#"data-name="([^"]+)""#;

/// Aki 详情页 → 标题 + 线路。集号在 URL 里，标签只用来兜底。
pub fn aki_parse_detail(html: &str, sid: &str) -> Detail {
    let mut title = RX_AKI_TITLE
        .caps(PAT_AKI_TITLE, html)
        .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
        .unwrap_or_default();
    if title.is_empty() {
        title = RX_AKI_NAME
            .caps(PAT_AKI_NAME, html)
            .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
            .unwrap_or_default();
    }
    let mut by_line: BTreeMap<u32, BTreeMap<u32, String>> = BTreeMap::new();
    for c in RX_AKI_EP.all(PAT_AKI_EP, html) {
        let (Some(rsid), Some(line), Some(no)) = (c.get(1), c.get(2), c.get(3)) else {
            continue;
        };
        if rsid.as_str() != sid {
            continue;
        }
        let (Ok(line), Ok(no)) = (line.as_str().parse::<u32>(), no.as_str().parse::<u32>()) else {
            continue;
        };
        let lab = c.get(4).map(|m| plain(m.as_str())).unwrap_or_default();
        by_line.entry(line).or_default().entry(no).or_insert_with(|| {
            if lab.is_empty() || lab.chars().all(|x| x.is_ascii_digit()) {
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

/// Aki 播放页里的 `player_aaaa.url` 是明文 m3u8；复用 anime7 的解码。
pub fn aki_parse_play(html: &str) -> String {
    a7_parse_play(html)
}

pub(super) static RX_MX_CARD: Rx = Rx::new();

pub(super) const PAT_MX_CARD: &str =
    r#"(?s)href="/detail/(\d+)/"\s+title="([^"]*)"[^>]*>.*?data-original="([^"]*)""#;

pub fn mx_parse_search(html: &str) -> Vec<SearchItem> {
    let mut out: Vec<SearchItem> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for c in RX_MX_CARD.all(PAT_MX_CARD, html) {
        let (Some(sid), Some(title), Some(cover)) = (c.get(1), c.get(2), c.get(3)) else {
            continue;
        };
        if seen.iter().any(|x| x == sid.as_str()) {
            continue;
        }
        seen.push(sid.as_str().to_string());
        out.push(SearchItem {
            sid: sid.as_str().to_string(),
            title: plain(title.as_str()),
            cover: cover.as_str().replace("&amp;", "&"),
            ..Default::default()
        });
    }
    out
}

pub(super) static RX_MX_EP: Rx = Rx::new();

pub(super) const PAT_MX_EP: &str =
    r#"(?s)href="/play/(\d+)-(\d+)-(\d+)/"[^>]*>(.*?)</a>"#;

pub(super) static RX_MX_H1: Rx = Rx::new();

pub(super) const PAT_MX_H1: &str = r"(?s)<h1[^>]*>(.*?)</h1>";

pub(super) static RX_MX_TITLE: Rx = Rx::new();

pub(super) const PAT_MX_TITLE: &str = r"(?s)<title[^>]*>(.*?)</title>";

pub(super) static RX_MX_BRAND: Rx = Rx::new();

pub(super) const PAT_MX_BRAND: &str = r"\s*[-—|]\s*MX动漫.*$";

pub fn mx_parse_detail(html: &str, sid: &str) -> Detail {
    let mut title = RX_MX_H1
        .caps(PAT_MX_H1, html)
        .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
        .unwrap_or_default();
    if title.is_empty() {
        title = RX_MX_TITLE
            .caps(PAT_MX_TITLE, html)
            .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
            .unwrap_or_default();
        title = RX_MX_BRAND.sub(PAT_MX_BRAND, &title, "").trim().to_string();
    }
    let mut by_line: BTreeMap<u32, BTreeMap<u32, String>> = BTreeMap::new();
    for c in RX_MX_EP.all(PAT_MX_EP, html) {
        let (Some(rsid), Some(line), Some(no)) = (c.get(1), c.get(2), c.get(3)) else {
            continue;
        };
        if rsid.as_str() != sid {
            continue;
        }
        let (Ok(line), Ok(no)) = (line.as_str().parse::<u32>(), no.as_str().parse::<u32>()) else {
            continue;
        };
        let lab = c.get(4).map(|m| plain(m.as_str())).unwrap_or_default();
        by_line.entry(line).or_default().entry(no).or_insert_with(|| {
            if lab.is_empty() || lab.chars().all(|x| x.is_ascii_digit()) {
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

pub(super) static RX_MX_M3U8: Rx = Rx::new();

pub(super) const PAT_MX_M3U8: &str = r#"https?://[^"'<>\\ ]+\.m3u8[^"'<>\\ ]*"#;

pub fn mx_parse_play(html: &str) -> String {
    // JSON 脚本里的 URL 常被转义成 `\/`，与 Web 端一致先反转义再匹配。
    let unesc = html.replace(r"\/", "/");
    RX_MX_M3U8
        .caps(PAT_MX_M3U8, &unesc)
        .and_then(|c| c.get(0).map(|m| m.as_str().replace("&amp;", "&")))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 老记录没有 source：封面域名要能反推出源。
    #[test]
    fn source_from_cover_host() {
        assert_eq!(
            source_of_cover("https://jpg.girigirilove.com/upload/vod/a.jpg"),
            "girigiri"
        );
        assert_eq!(source_of_cover("https://ani7.b-cdn.net/a.jpg"), "anime7");
        assert_eq!(source_of_cover("https://lain.bgm.tv/a.jpg"), "");
        assert_eq!(source_of_cover(""), "");
    }

    /// ★ AGE 搜索页的真实卡片形状（逐字节抄自 2026-11-23 的线上页面）。
    const AGE_SEARCH: &str = r#"<div class="card cata_video_item py-4">
<div class="d-flex"><div class="video_cover"><div class="video_cover_wrapper">
<a href="http://www.agedm.io/detail/20260029" class="d-block" title="葬送的芙莉莲 第二季"><img class="video_thumbs lazyload" src="https://p1.bdxiguaimg.com/origin/137860000e3053288f11f" data-original="https://gimg4.baidu.com/gimg/app=2001&amp;n=0&amp;fmt=jpeg&amp;src=https%3A%2F%2Fcdn.aqdstatic.com%3A966%2Fage%2Fcovers%2F20260029.jpg" alt="葬送的芙莉莲 第二季"></a>
<span class="video_play_status rounded text-truncate">第10集(完结)</span>
</div></div>
<div class="card-body">
<h5 class="card-title"><a href="http://www.agedm.io/detail/20260029">葬送的芙莉莲 第二季</a></h5>
<div class="video_detail_info"><span>动画种类：</span>TV</div><div class="video_detail_info"><span>首播时间：</span>2026-01-16</div>
<div class="video_detail_info"><span>简介：</span>勇者一行击败魔王之后的故事。</div>
</div></div></div>"#;

    #[test]
    fn age_search_card() {
        let got = age_parse_search(AGE_SEARCH);
        assert_eq!(got.len(), 1, "真实卡片必须解出 1 条：{got:?}");
        let it = &got[0];
        assert_eq!(it.sid, "20260029");
        assert_eq!(it.title, "葬送的芙莉莲 第二季");
        assert_eq!(it.eps, 10, "「第10集(完结)」要认成 10 集");
        assert_eq!(it.year, "2026");
        assert_eq!(it.kind, "TV");
        assert!(it.cover.starts_with("https://gimg4.baidu.com/"));
        assert!(!it.cover.contains("&amp;"), "封面 URL 里的 &amp; 要还原");
        assert!(it.desc.contains("勇者一行"));
    }

    /// ★ AGE 详情页：线路号藏在 href 里，不是 tab 的 key。
    const AGE_DETAIL: &str = r##"<title>葬送的芙莉莲 第二季 - AGE动漫</title>
<a data-bs-target="#playlist-source-xigua" data-bs-toggle="tab" href="#">&nbsp;</a>
<a data-bs-target="#playlist-source-ffm3u8" data-bs-toggle="tab" href="#">非凡</a>
<a data-bs-target="#playlist-source-bfzym3u8" data-bs-toggle="tab" href="#">暴风</a>
<div class="tab-pane" id="playlist-source-xigua">
<ul class="video_detail_episode"><li><a href="/play/20260029/1/1" class="x">第01集</a></li><li><a href="/play/20260029/1/2" class="x">第02集</a></li></ul></div>
<div class="tab-pane" id="playlist-source-ffm3u8">
<ul class="video_detail_episode"><li><a href="/play/20260029/2/1" class="x">第01集</a></li><li><a href="/play/20260029/2/2" class="x">第02集</a></li><li><a href="/play/20260029/2/3" class="x">第03集</a></li></ul></div>
<div class="tab-pane" id="playlist-source-bfzym3u8">
<ul class="video_detail_episode"><li><a href="/play/20260029/3/1" class="x">第1集</a></li></ul></div>"##;

    #[test]
    fn age_detail_lines() {
        let d = age_parse_detail(AGE_DETAIL);
        assert_eq!(d.title, "葬送的芙莉莲 第二季", "「 - AGE动漫」要剥掉");
        assert_eq!(d.lines.len(), 3);
        let ff = d
            .lines
            .iter()
            .find(|l| l.key == "ffm3u8")
            .expect("要有非凡");
        assert_eq!(ff.label, "非凡");
        assert_eq!(ff.line, 2, "线路号是 href 中间那个数字，不是 key");
        assert_eq!(ff.count, 3);
        assert_eq!(ff.eps[0].no, 1);
        assert_eq!(ff.eps[0].label, "第01集");
        assert!(!ff.vip, "非凡不是加密线");
        let xg = d.lines.iter().find(|l| l.key == "xigua").expect("要有西瓜");
        assert!(xg.vip, "xigua 是加密线，要标 vip");
        assert_eq!(xg.label, "xigua", "标签为空时退回 key");
        assert_eq!(xg.line, 1);
    }

    #[test]
    fn age_iframe_and_vurl() {
        let play = r#"<iframe allowfullscreen="true" id="iframeForVideo" src="https://jx.wuzhoupai.com:8443/m3u8/?url=age_e699&amp;x=1"></iframe>"#;
        let src = age_parse_iframe_src(play);
        assert_eq!(src, "https://jx.wuzhoupai.com:8443/m3u8/?url=age_e699&x=1");
        assert!(age_parse_iframe_src("<p>没有播放器</p>").is_empty());

        let jx = r#"<script>var Vurl = 'https://vip.ffzy-plays.com/20260116/49545/index.m3u8';</script>"#;
        assert_eq!(
            age_parse_vurl(jx),
            "https://vip.ffzy-plays.com/20260116/49545/index.m3u8"
        );
        // 双引号也认
        assert_eq!(
            age_parse_vurl(r#"var Vurl = "https://x/a.m3u8";"#),
            "https://x/a.m3u8"
        );
        // ★ 加密源给的是 120 位 hex token，不是地址 —— 必须判成空，
        //   否则播放器拿到 502 一秒闪退、什么都不说。
        let hex = format!("<script>var Vurl = '{}';</script>", "a".repeat(120));
        assert_eq!(age_parse_vurl(&hex), "", "hex token 不能当地址");
        assert_eq!(age_parse_vurl("<p>改版了</p>"), "");
    }

    /// ★ Anime7 搜索页的真实卡片形状。
    const A7_SEARCH: &str = r#"<li class="hl-list-item hl-col-xs-12"><div class="hl-item-wrap clearfix">
<div class="hl-item-pic"><a class="hl-item-thumb hl-lazy" href="/vod-detail/9467/" title="葬送的芙莉莲第二季" data-original="https://ani7.b-cdn.net/upload/vod/20260116-1/c875791cdf.webp">
<div class="hl-pic-text"><span class="hl-lc-1 remarks">已完结</span></div></a></div>
<div class="hl-item-content"><div class="hl-item-title hl-text-site hl-lc-2"><a href="/vod-detail/9467/" title="葬送的芙莉莲第二季">葬送的芙莉莲第二季</a></div></div>
</div></li>"#;

    #[test]
    fn a7_search_card() {
        let got = a7_parse_search(A7_SEARCH);
        assert_eq!(got.len(), 1, "真实卡片必须解出 1 条：{got:?}");
        assert_eq!(got[0].sid, "9467");
        assert_eq!(got[0].title, "葬送的芙莉莲第二季");
        assert_eq!(
            got[0].cover,
            "https://ani7.b-cdn.net/upload/vod/20260116-1/c875791cdf.webp"
        );
    }

    /// ★ Anime7 详情页：同一个 href 在页面上出现好几次，去重后按集号排序。
    const A7_DETAIL: &str = r#"<title>《葬送的芙莉莲第二季》- 详情页 | Anime7 动画线上看</title>
<a href="/vod-play/9467-1-1/" class="hl-play">播放</a>
<a href="/vod-play/9467-1-1/">第01集</a>
<a href="/vod-play/9467-1-1/">第01集</a>
<a href="/vod-play/9467-1-2/">第02集</a>
<a href="/vod-play/9467-1-3/"></a>"#;

    #[test]
    fn a7_detail_lines() {
        let d = a7_parse_detail(A7_DETAIL);
        assert_eq!(
            d.title, "葬送的芙莉莲第二季",
            "《》和站点后缀都要剥掉：{}",
            d.title
        );
        assert_eq!(d.lines.len(), 1, "只有一条线路");
        let l = &d.lines[0];
        assert_eq!(l.line, 1);
        assert_eq!(l.key, "1");
        assert_eq!(l.label, "线路1");
        assert_eq!(l.count, 3, "重复的 href 要去重，实际 {}", l.count);
        assert_eq!(l.eps[0].no, 1);
        assert_eq!(l.eps[2].no, 3);
        assert_eq!(l.eps[2].label, "第 3 集", "空标签要补成「第 N 集」");
    }

    /// ★ 这家的 url 是 **base64(百分号编码)**，少解一层就播不了。
    #[test]
    fn a7_play_url_double_decode() {
        // 真实值：base64 解出来是 %68%74%74%70%73%3A%2F%2F… 再 unquote 才是 https
        let vip = "JTY4JTc0JTc0JTcwJTczJTNBJTJGJTJGJTc2JTY5JTcwJTJFJTY0JTc5JTc0JTc0JTJEJTYzJTY5JTZFJTY1JTZEJTYxJTJFJTYzJTZGJTZEJTJGJTMyJTMw";
        assert_eq!(
            a7_decode_play_url(vip),
            "",
            "第三方解析地址不是 m3u8，不能当中继列表"
        );
        // 两层解码：base64 → 百分号 → https://x/a.m3u8
        let enc = "JTY4JTc0JTc0JTcwJTczJTNBJTJGJTJGJTc4JTJGJTYxJTJFJTZEJTMzJTc1JTM4";
        assert_eq!(a7_decode_play_url(enc), "https://x/a.m3u8");
        // 解码后的 mp4 直链（含 query）也放行，与 Web 端一致
        let enc_mp4 = "JTY4JTc0JTc0JTcwJTczJTNBJTJGJTJGJTc4JTJGJTYxJTJFJTZEJTcwJTM0JTNGJTZCJTNEJTMx";
        assert_eq!(a7_decode_play_url(enc_mp4), "https://x/a.mp4?k=1");
        // 已经是 http 的仅放行 m3u8 / .mp4
        assert_eq!(a7_decode_play_url("https://x/a.m3u8"), "https://x/a.m3u8");
        assert_eq!(a7_decode_play_url("https://x/a.mp4?tok=1"), "https://x/a.mp4?tok=1");
        assert_eq!(a7_decode_play_url("https://vip.dytt-cinema.com/20"), "");
        assert_eq!(a7_decode_play_url("https://x/a.mp4.html"), "");
        // 解不出来 → 空串（上层会说"这条线路没给可解的地址"）
        assert_eq!(a7_decode_play_url("!!!not-base64!!!"), "");
        assert_eq!(a7_decode_play_url(""), "");
        // 解出来不是 http 也算空
        assert_eq!(a7_decode_play_url("aGVsbG8="), "", "hello 不是地址");
    }

    #[test]
    fn a7_parse_play_from_json() {
        // 真实页面上 player_aaaa 后面跟的是 </script>
        let html = r#"<script>var player_aaaa={"flag":"play","encrypt":2,"url":"JTY4JTc0JTc0JTcwJTczJTNBJTJGJTJGJTc2JTY5JTcwJTJFJTY0JTc5JTc0JTc0JTJEJTYzJTY5JTZFJTY1JTZEJTYxJTJFJTYzJTZGJTZEJTJGJTMyJTMw","url_next":"x"}</script>"#;
        // 解出来是第三方 VIP 解析地址，不是 m3u8：不许当中继列表用
        assert_eq!(a7_parse_play(html), "");
        let plain = r#"<script>player_aaaa={"flag":"play","encrypt":0,"url":"https://cdn/x/index.m3u8"}</script>"#;
        assert_eq!(a7_parse_play(plain), "https://cdn/x/index.m3u8");
        // 没有 player_aaaa
        assert_eq!(a7_parse_play("<p>挂了</p>"), "");
        // JSON 里没有 url
        assert_eq!(a7_parse_play(r#"<script>player_aaaa={"a":1}</script>"#), "");
    }

    #[test]
    fn registry_shape() {
        assert_eq!(
            source_ids(),
            vec!["girigiri", "akianime", "anime7", "mxdm", "age"],
            "注册表顺序 = 实测画质/码率优先：girigiri > Aki > Anime7 > MX > AGE"
        );
        assert_eq!(DEFAULT_SOURCE, "girigiri", "默认源与 Web 端一致（避开 AGE 加密线 1）");
        assert_eq!(default_source(), DEFAULT_SOURCE, "const DEFAULT_SOURCE must match JSON default_source()");
        assert!(site("age").is_some());
        assert!(site("girigiri").is_some());
        assert!(site("akianime").is_some());
        assert!(site("mxdm").is_some());
        assert!(site("nope").is_none());
        // 封面白名单要能覆盖到真实封面域名
        let a7 = site("anime7").expect("anime7");
        assert!(a7.cover_hosts.contains(&"b-cdn.net"));
        assert!(site("girigiri").expect("girigiri").cover_hosts.contains(&"girigirilove.com"));
    }

    #[test]
    fn registry_matches_shared_json() {
        let doc: Value = serde_json::from_str(ONSRC_SITES_JSON).expect("valid onsrc_sites.json");
        assert_eq!(doc["default_source"].as_str(), Some(default_source()));
        assert_eq!(doc["default_source"].as_str(), Some(DEFAULT_SOURCE));
        let mut expected = doc["sites"].as_array().expect("sites array").clone();
        expected.sort_by_key(|v| v["order"].as_u64().unwrap_or(u64::MAX));
        assert_eq!(SITES.len(), expected.len());
        for (idx, (s, j)) in SITES.iter().zip(expected.iter()).enumerate() {
            assert_eq!(j["order"].as_u64(), Some(idx as u64));
            assert_eq!(s.id, j["id"].as_str().unwrap_or(""));
            assert_eq!(s.label, j["label"].as_str().unwrap_or(""));
            assert_eq!(s.icon, j["icon"].as_str().unwrap_or(""));
            assert_eq!(u64::from(s.tier), j["tier"].as_u64().unwrap_or(999));
            assert_eq!(s.base_default, j["base"].as_str().unwrap_or(""));
            assert_eq!(s.base_cfg, j["base_cfg"].as_str().unwrap_or(""));
            assert_eq!(s.api_default, j["api"].as_str().unwrap_or(""));
            assert_eq!(s.gap, j["gap"].as_f64().unwrap_or(-1.0));
            assert_eq!(s.insecure_tls, j["insecure_tls"].as_bool().unwrap_or(false));
            assert_eq!(s.ttl_play, j["ttl_play"].as_u64().unwrap_or(0));
            let vip: Vec<&str> = j["vip_lines"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            assert_eq!(s.vip_lines, vip.as_slice());
            let prio: Vec<&str> = j["line_priority"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            assert_eq!(s.line_priority, prio.as_slice());
            let clean: Vec<&str> = j["clean_lines"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            assert_eq!(s.clean_lines, clean.as_slice());
            let hosts: Vec<&str> = j["cover_hosts"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            assert_eq!(s.cover_hosts, hosts.as_slice());
        }
    }

    #[test]
    fn girigiri_json_search_detail_and_mp4() {
        let search = json!({"info":{"rows":[
            {"vod_id":26879,"vod_name":"葬送的芙莉莲 第二季","vod_pic":"https://jpg.g/1.webp","vod_year":"2026","vod_remarks":"已完结"}
        ]}});
        let got = gg_parse_search(&search);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].sid, "26879");
        assert_eq!(got[0].title, "葬送的芙莉莲 第二季");
        assert_eq!(got[0].status, "已完结");

        let detail = json!({"info":{
            "vod_name":"葬送的芙莉莲 第二季",
            "vod_play_from":"chs$$$cht",
            "vod_play_url":"01$https://ana/a1.mp4#02$https://ana/a2.mp4$$$01$https://ana/b1.mp4"
        }});
        let d = gg_parse_detail(&detail);
        assert_eq!(d.title, "葬送的芙莉莲 第二季");
        assert_eq!(d.lines.len(), 2);
        assert_eq!(d.lines[0].label, "简中");
        assert_eq!(d.lines[0].eps[1].no, 2);
        assert_eq!(gg_play_url(&detail, 2, "1"), "https://ana/b1.mp4");
    }

    #[test]
    fn aki_search_detail_and_plain_m3u8() {
        let search = r#"<div class="vod-detail style-detail cor4 search-list"><a target="_blank" href="/bgmdetail/dPDDDE.html"><h3 class="slide-info-title hide">葬送的芙莉莲</h3></a><img data-src="/upload/a.jpg" /></div>"#;
        let got = aki_parse_search(search, "https://www.akianime.cc");
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].sid, "dPDDDE");
        assert_eq!(got[0].title, "葬送的芙莉莲");
        assert_eq!(got[0].cover, "https://www.akianime.cc/upload/a.jpg");

        let detail = r#"<h3 class="slide-info-title hide">葬送的芙莉莲</h3><li><a href="/bgmplay/dPDDDE-1-1.html">01</a></li><li><a href="/bgmplay/dPDDDE-1-2.html">02</a></li><li><a href="/bgmplay/dPDDDE-5-1.html">01</a></li>"#;
        let d = aki_parse_detail(detail, "dPDDDE");
        assert_eq!(d.title, "葬送的芙莉莲");
        assert_eq!(d.lines.len(), 2);
        assert_eq!(d.lines[0].line, 1);
        assert_eq!(d.lines[0].eps.len(), 2);
        assert_eq!(d.lines[1].line, 5);

        let play = r#"<script>player_aaaa={"url":"https://c1.rrcdnbf5.com/video/第01集/index.m3u8"}</script>"#;
        assert_eq!(
            aki_parse_play(play),
            "https://c1.rrcdnbf5.com/video/第01集/index.m3u8"
        );
    }

    #[test]
    fn mx_search_detail_and_m3u8() {
        let search = r#"<li><a class="cover" href="/detail/18338/" title="葬送的芙莉莲第二季" target="_blank"><img class="lazy" data-original="https://pic3/1.jpg" src="/load.gif"></a></li>"#;
        let got = mx_parse_search(search);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].sid, "18338");
        assert_eq!(got[0].title, "葬送的芙莉莲第二季");

        let detail = r#"<h1>葬送的芙莉莲第二季</h1><a href="/play/18338-1-1/">01</a><a href="/play/18338-1-2/">02</a><a href="/play/18338-2-1/">01</a>"#;
        let d = mx_parse_detail(detail, "18338");
        assert_eq!(d.lines.len(), 2);
        assert_eq!(d.lines[0].eps[1].no, 2);

        let play =
            r#"<script>var x="https://svip.yzzy33-play.vip/20260116/4703_ac4395ad/index.m3u8";</script>"#;
        assert_eq!(
            mx_parse_play(play),
            "https://svip.yzzy33-play.vip/20260116/4703_ac4395ad/index.m3u8"
        );
        let escaped =
            r#"<script>var player_aaaa={"url":"https:\/\/svip.yzzy33-play.vip\/20260116\/4703_ac4395ad\/index.m3u8?a=1&amp;b=2"};</script>"#;
        assert_eq!(
            mx_parse_play(escaped),
            "https://svip.yzzy33-play.vip/20260116/4703_ac4395ad/index.m3u8?a=1&b=2"
        );
    }

    #[test]
    fn plain_strips_tags_and_entities() {
        assert_eq!(plain("<b>葬送的芙莉莲</b>"), "葬送的芙莉莲");
        assert_eq!(plain("  A &amp; B  "), "A & B");
        assert_eq!(plain(""), "");
    }

    #[test]
    fn take_chars_is_char_safe() {
        // 按字节切会切在 CJK 中间 panic；这里必须是字符数
        assert_eq!(take_chars("葬送的芙莉莲", 3), "葬送的");
        assert_eq!(take_chars("abc", 10), "abc");
        assert_eq!(take_chars("", 5), "");
    }

    #[test]
    fn detail_parsers_extract_metadata_fields() {
        let gg = json!({
            "info": {
                "vod_name": "水星领航员 第一季",
                "vod_year": "2005",
                "vod_class": "治愈,日常",
                "vod_remarks": "已完结",
                "vod_blurb": "由人类改造而成的水之星球 AQUA 上的故事。",
                "vod_play_from": "chs",
                "vod_play_url": "01$https://cdn/1.mp4#02$https://cdn/2.mp4"
            }
        });
        let gd = gg_parse_detail(&gg);
        assert_eq!(gd.year, "2005");
        assert_eq!(gd.kind, "治愈,日常");
        assert_eq!(gd.status, "已完结");
        assert!(gd.desc.contains("水之星球"));

        let age = r##"<title>水星领航员 - AGE动漫</title>
<div class="video_detail_info"><span>动画种类：</span>TV</div>
<div class="video_detail_info"><span>首播时间：</span>2005-10-05</div>
<div class="video_detail_info"><span>播放状态：</span>已完结</div>
<div class="video_detail_info"><span>简介：</span>水无灯里来到新威尼斯。</div>
<a data-bs-target="#playlist-source-ffm3u8" data-bs-toggle="tab" href="#">非凡</a>
<div class="tab-pane" id="playlist-source-ffm3u8"><a href="/play/1/2/1">第01集</a></div>"##;
        let ad = age_parse_detail(age);
        assert_eq!(ad.year, "2005");
        assert_eq!(ad.kind, "TV");
        assert_eq!(ad.status, "已完结");
        assert!(ad.desc.contains("新威尼斯"));
    }
}

