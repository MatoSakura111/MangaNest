use super::*;
use tokio::sync::OnceCell;

/// 关键词 → 五个源的资源列表。
///
/// 各源独立并发，**单源失败不影响其他**，但失败的源要进 `errors`（见模块注释）。
///
/// 命中缓存直接返回；未命中时用「在途单飞」把同 key 的并发调用合并成一次网络搜索，
/// 预热与页面共用同一份在途结果，外网再慢也只跑一趟。
pub async fn search_resources(
    state: std::sync::Arc<crate::state::AppState>,
    q: &str,
    limit: usize,
) -> Value {
    let query = q.trim().to_string();
    if query.is_empty() {
        return json!({"ok": false, "error": "没给关键词"});
    }
    let limit = limit.clamp(1, 1000);
    if let Some(hit) = cache_get(&query, limit) {
        return hit;
    }
    let key = (query.clone(), limit);
    once_shared(inflight(), key, || async move {
        // 成为 leader 后再查一次缓存：堵住「上一个 leader 刚写完缓存、本次恰好插了新 cell」的小窗口。
        if let Some(hit) = cache_get(&query, limit) {
            return hit;
        }
        run_search(state, query, limit).await
    })
    .await
}

/// 在途搜索表：key=(规范化 query, limit) → 共享的结果单元。
type FlightMap = Mutex<HashMap<(String, usize), Arc<OnceCell<Value>>>>;

fn inflight() -> &'static FlightMap {
    static M: std::sync::OnceLock<FlightMap> = std::sync::OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 通用单飞：同一个 key 的并发调用只执行一次 `f`，其余 await 同一份结果。
///
/// 只在**短作用域**里锁 `std::sync::Mutex` 取/插 `Arc<OnceCell>` 后立刻放锁，
/// 绝不持 guard 跨 `.await`（否则 future 不是 Send，cargo 会直接报错）。
/// `tokio::sync::OnceCell::get_or_init` 保证首个闭包执行、其余调用共享同一结果。
pub(super) async fn once_shared<K, T, F, Fut>(
    map: &Mutex<HashMap<K, Arc<OnceCell<T>>>>,
    key: K,
    f: F,
) -> T
where
    K: std::hash::Hash + Eq + Clone,
    T: Clone,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = T>,
{
    let cell: Arc<OnceCell<T>> = {
        let mut g = map.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        g.entry(key.clone())
            .or_insert_with(|| Arc::new(OnceCell::new()))
            .clone()
    };
    let value = cell.get_or_init(f).await.clone();
    {
        let mut g = map.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if g.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, &cell)) {
            g.remove(&key);
        }
    }
    value
}

/// 真正打五源并写缓存；从 `search_resources` 抽出，供单飞只跑一次。
async fn run_search(
    state: std::sync::Arc<crate::state::AppState>,
    query: String,
    limit: usize,
) -> Value {
    let (a, b, c, d, e) = tokio::join!(
        budgeted(search_acgnx(&state, &query, limit)),
        budgeted(search_comicat(&state, &query, limit)),
        budgeted(search_dmhy(&state, &query, limit)),
        budgeted(search_mikan(&state, &query, limit)),
        budgeted(search_nyaa(&state, &query, limit)),
    );

    let mut items: Vec<Value> = Vec::new();
    let mut counts = Map::new();
    let mut errors: Vec<String> = Vec::new();
    let mut partial = false;
    for (name, (rows, err, timed)) in [
        ("acgnx", a),
        ("comicat", b),
        ("dmhy", c),
        ("mikan", d),
        ("nyaa", e),
    ] {
        counts.insert(name.into(), json!(rows.len()));
        partial |= timed || !err.is_empty();
        if !err.is_empty() {
            // 少一个源必须让人看得见（不许悄悄变少）
            errors.push(format!("{name} 没查成：{err}"));
        }
        items.extend(rows);
    }

    let doc = json!({
        "ok": true,
        "q": query,
        "items": items,
        "total": items.len(),
        "counts": counts,
        "errors": errors,
        "partial": partial,
    });
    /* 完整结果缓存 120 秒；有源超预算只缓存 20 秒，下一次能尽快补齐。 */
    let ttl = if partial { RES_PARTIAL_TTL } else { RES_TTL };
    cache_put(&query, limit, &doc, ttl);
    doc
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 磁力必须带 `&tr=`：源站很多只给 btih，复制到别的客户端也得能连上。
    #[test]
    fn magnet_carries_public_trackers() {
        let m = magnet_of("0651a36393eabaf6aee48624efc951983ebd3156", "某番 01");
        assert!(m.starts_with("magnet:?xt=urn:btih:0651a36393eabaf6aee48624efc951983ebd3156&dn="));
        let tr = m.matches("&tr=").count();
        assert_eq!(tr, crate::btdl::TRACKERS.len(), "每个 tracker 一条 &tr=");
        assert!(m.contains("udp://tracker.opentrackr.org:1337/announce"), "{m}");
        assert!(m.contains("https://tracker.torrent.eu.org/announce"), "{m}");
    }

    /// 命名空间只按 localname 认（nyaa 用 `nyaa:`，mikan 用自己的）。
    #[test]
    fn rss_parses_namespaced_items() {
        let xml = r#"<?xml version="1.0"?>
<rss xmlns:nyaa="https://nyaa.si/xmlns/nyaa">
<channel><item>
  <title>[字幕组] 某番 - 01 [1080p]</title>
  <nyaa:seeders>42</nyaa:seeders>
  <link>https://x/a.torrent</link>
  <pubDate>Sun, 22 Nov 2026 10:00:00 +0000</pubDate>
</item></channel></rss>"#;
        let items = rss_items(xml);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "[字幕组] 某番 - 01 [1080p]");
        assert_eq!(items[0]["seeders"], "42", "命名空间要按 localname 取");
        assert_eq!(items[0]["link"], "https://x/a.torrent");
    }

    /// mikan 的 `<torrent>` 里还有一个 `<link>`：**先到的赢**。
    #[test]
    fn rss_first_wins() {
        let xml = r#"<rss><channel><item>
<link>https://mikan/page</link>
<enclosure url="https://mikan/D/2026/x.torrent" length="12345" type="application/x-bittorrent"/>
</item></channel></rss>"#;
        let items = rss_items(xml);
        assert_eq!(items[0]["link"], "https://mikan/page");
        assert_eq!(items[0]["@url"], "https://mikan/D/2026/x.torrent");
        assert_eq!(items[0]["@length"], "12345");
    }

    /// CDATA 里的 `&amp;` 要还原，否则番名乱码、字幕组认不出。
    #[test]
    fn rss_unescapes_entities() {
        let xml = r#"<rss><channel><item>
<title><![CDATA[A &amp; B 字幕组 &lt;1080p&gt;]]></title>
</item></channel></rss>"#;
        let items = rss_items(xml);
        assert_eq!(items[0]["title"], "A & B 字幕组 <1080p>");
    }

    /// 自闭合 `<enclosure .../>` 的属性必须被取到（dmhy 就靠这个拿磁力）。
    #[test]
    fn self_closing_enclosure_attrs() {
        let xml = r#"<rss><channel><item>
<title>t</title>
<enclosure url="magnet:?xt=urn:btih:ABC&amp;dn=x" length="123" type="application/x-bittorrent"/>
</item></channel></rss>"#;
        let items = rss_items(xml);
        assert_eq!(items.len(), 1);
        assert_eq!(
            items[0].get("@url").and_then(|v| v.as_str()).unwrap_or(""),
            "magnet:?xt=urn:btih:ABC&dn=x",
            "自闭合标签的 url 属性要取到并解实体：{:?}",
            items[0]
        );
        assert_eq!(items[0]["@length"], "123");
    }

    /// ★ dmhy 的真实形状（逐字节抄自真实 RSS，2026-11-23）：
    ///
    /// `<enclosure … ></enclosure>` —— **有闭合标签、内容是空**。
    /// 以前"找到闭合标签就取文本然后 continue"，属性永远轮不到解析，
    /// 于是 dmhy 稳定 0 条且不报错。这条测试就是钉死这个回归。
    ///
    /// 同时钉住：description 的 CDATA 里是整段裸 HTML（含 `<a href>` / `</p>`），
    /// 必须整块吃掉，不能把后面的 enclosure 卷进去。
    const REAL_DMHY_ITEM: &str = r#"<item>
<title><![CDATA[【喵萌奶茶屋】★01月新番★[葬送的芙莉蓮 / Sousou no Frieren][29-38][BDRip][1080p][繁日雙語]]]></title>
<link>http://share.dmhy.org/topics/view/729092_01_Sousou_no_Frieren_29-38_BDRip_1080p.html</link>
<pubDate>Sat, 17 Oct 2026 23:42:42 +0800</pubDate>
<description><![CDATA[<p><img src="https://s2.loli.net/2023/10/04/x.png" width="1000px" /></p>
<hr />
<p>奶茶屋所有最新的【<a href="https://github.com/x" target="_blank"><strong>外掛字幕</strong></a>】在這裡。</p>
<hr />
<p>若有問題回報，可以通過 <a href="https://docs.google.com/forms/d/e/x/viewform"><strong>Google 表單</strong></a> 進行回報。
</p>]]></description>
<enclosure url="magnet:?xt=urn:btih:RZHII4NSE3RRD233HN3UO3XMPA2AKLN5&amp;dn=&amp;tr=http%3A%2F%2F104.143.10.61%3A8000%2Fannounce&amp;tr=udp%3A%2F%2F104.143.10.61%3A8000%2Fannounce"  length="1"  type="application/x-bittorrent" ></enclosure>
<author><![CDATA[nekomoekissaten]]></author>
<guid isPermaLink="true" >http://share.dmhy.org/topics/view/729092_01.html</guid>
<category domain="http://share.dmhy.org/topics/list/sort_id/31" ><![CDATA[季度全集]]></category>
</item>"#;

    #[test]
    fn dmhy_real_shape_yields_magnet() {
        let xml = format!("<rss><channel>{REAL_DMHY_ITEM}</channel></rss>");
        let items = rss_items(&xml);
        assert_eq!(items.len(), 1, "真实形状必须切出 1 个 item");
        let it = &items[0];
        assert_eq!(
            it.get("@url").and_then(|v| v.as_str()).unwrap_or(""),
            "magnet:?xt=urn:btih:RZHII4NSE3RRD233HN3UO3XMPA2AKLN5&dn=&tr=http%3A%2F%2F104.143.10.61%3A8000%2Fannounce&tr=udp%3A%2F%2F104.143.10.61%3A8000%2Fannounce",
            "enclosure 有闭合标签但内容为空，url 属性照样要取到；keys={:?}",
            it.keys().collect::<Vec<_>>()
        );
        assert_eq!(it["@length"], "1");
        // 兄弟节点一个都不能少（CDATA 里的裸 HTML 不许把后面吞掉）
        assert_eq!(
            it["title"],
            "【喵萌奶茶屋】★01月新番★[葬送的芙莉蓮 / Sousou no Frieren][29-38][BDRip][1080p][繁日雙語]"
        );
        assert_eq!(it["author"], "nekomoekissaten");
        assert_eq!(it["category"], "季度全集");
        assert_eq!(
            it["guid"],
            "http://share.dmhy.org/topics/view/729092_01.html"
        );
        assert!(it["description"]
            .as_str()
            .unwrap_or("")
            .contains("外掛字幕"));
    }

    /// ★ dmhy 的 btih 是 base32，必须换成 hex，而且 dn / tr 不能丢。
    #[test]
    fn dmhy_magnet_btih_becomes_hex() {
        let mag = "magnet:?xt=urn:btih:RZHII4NSE3RRD233HN3UO3XMPA2AKLN5&dn=&tr=http%3A%2F%2Fx%2Fa";
        let got = magnet_hex_btih(mag);
        assert_eq!(
            got,
            "magnet:?xt=urn:btih:8e4e8471b226e311eb7b3b77476eec7834052dbd&dn=&tr=http%3A%2F%2Fx%2Fa",
            "base32 → hex，trackers 原样保留"
        );
        // 已经是 hex 的原样返回（别把 40 位 hex 再解一遍 base32）
        let hex = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=x";
        assert_eq!(magnet_hex_btih(hex), hex);
        // 解不出来的原样返回，不许变成空串
        assert_eq!(
            magnet_hex_btih("magnet:?xt=urn:btih:short"),
            "magnet:?xt=urn:btih:short"
        );
    }

    /// 用**真实的 dmhy RSS** 整份跑一遍（夹具 2MB，没进 git，本机才有）。
    #[test]
    fn real_dmhy_fixture() {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata_dmhy.xml");
        let Ok(xml) = std::fs::read_to_string(&path) else {
            return; // 没夹具就跳过
        };
        let items = rss_items(&xml);
        assert!(
            items.len() > 100,
            "真实 RSS 里必须解析出上百个 item，实际 {}",
            items.len()
        );
        let first = &items[0];
        assert!(first.get("title").is_some(), "要有 title: {first:?}");
        let url = first.get("@url").and_then(|v| v.as_str()).unwrap_or("");
        assert!(
            url.starts_with("magnet:"),
            "第一条的 @url 应是 magnet，实际 {:?}\nkeys={:?}",
            url,
            first.keys().collect::<Vec<_>>()
        );
        // 整份文件里每个 item 都该有磁力（dmhy 的 RSS 只给磁力，不给 .torrent）
        let with_magnet = items
            .iter()
            .filter(|d| {
                d.get("@url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .starts_with("magnet:")
            })
            .count();
        assert_eq!(
            with_magnet,
            items.len(),
            "所有 item 都该有磁力，只有 {with_magnet}/{} 有",
            items.len()
        );
        // 且每条都能换成 40 位 hex
        for d in &items {
            let mag = d.get("@url").and_then(|v| v.as_str()).unwrap_or("");
            assert_eq!(
                magnet_hex_btih(mag).len(),
                mag.len() - 32 + 40,
                "btih 必须换成 40 位 hex：{mag}"
            );
        }
    }

    /// `parse_attrs` 对真实 enclosure 头的结果（定位用）。
    #[test]
    fn parse_attrs_on_real_enclosure_head() {
        let head = r#"enclosure url="magnet:?xt=urn:btih:ABC&amp;dn=x" length="123" type="application/x-bittorrent"/"#;
        let got = parse_attrs(head);
        println!("parse_attrs => {got:?}");
        assert!(
            got.iter().any(|(k, _)| k == "url"),
            "必须解析出 url 属性：{got:?}"
        );
    }

    /// 复刻 dmhy 的真实形状：description 的 CDATA 里有一堆裸标签，
    /// 后面紧跟自闭合的 `<enclosure .../>`。
    #[test]
    fn cdata_with_html_then_enclosure() {
        let xml = r#"<rss><channel><item>
<title>T</title>
<description><![CDATA[<p><img src="a.png" /></p>
<hr />
<p>text</p>]]></description>
<enclosure url="magnet:?xt=urn:btih:ABCD&amp;dn=x" length="123" type="application/x-bittorrent"/>
<guid isPermaLink="true">http://x/show-1.html</guid>
</item></channel></rss>"#;
        let items = rss_items(xml);
        assert_eq!(items.len(), 1);
        let it = &items[0];
        assert!(
            it.get("@url").is_some(),
            "CDATA 里有裸 HTML 时，后面的 enclosure 属性仍要取到。keys={:?}",
            it.keys().collect::<Vec<_>>()
        );
    }

    /// description 的 CDATA 里含 `]]>` 之外还有裸标签；确认它没吞掉后面的 enclosure。
    #[test]
    fn description_cdata_does_not_swallow_siblings() {
        let xml = r#"<rss><channel><item>
<title>T</title>
<link>http://x/view/1.html</link>
<description><![CDATA[<p><img src="a.png" /></p><p>x</p>]]></description>
<enclosure url="magnet:?xt=urn:btih:QQ&amp;dn=y"  length="1"  type="application/x-bittorrent" >
<author>g</author>
<guid isPermaLink="true">http://x/show-2.html</guid>
<category>c</category>
</item></channel></rss>"#;
        let it = &rss_items(xml)[0];
        println!("keys={:?}", it.keys().collect::<Vec<_>>());
        assert!(it.get("@url").is_some(), "enclosure 的 url 要取到");
        assert_eq!(it["author"], "g", "后面的兄弟节点不该被吃掉");
        assert_eq!(it["category"], "c");
    }

    /// 逐段缩小范围：用真实 item 块，看是哪个元素把 enclosure 吃掉。
    #[test]
    fn real_item_minimized() {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("testdata_dmhy.xml");
        let Ok(xml) = std::fs::read_to_string(&path) else {
            return;
        };
        let i = xml.find("<item>").unwrap_or(0);
        let j = xml[i..].find("</item>").map(|x| i + x).unwrap_or(xml.len());
        let block = &xml[i + 6..j];
        let mut d = Map::new();
        collect_tags(block, &mut d);
        println!("minimized keys={:?}", d.keys().collect::<Vec<_>>());
        assert!(d.get("@url").is_some(), "最小化后仍要取到 @url");
    }

    /// 判死按域名算，且要**连续失败两次**才成立（一次超时不算死）。
    #[test]
    fn dead_host_tracking() {
        assert_eq!(
            host_of("https://share.dmhy.org/topics/rss/rss.xml?keyword=x"),
            "share.dmhy.org"
        );
        assert_eq!(
            host_of("http://2.comicat.122000.xyz/rss-x.xml"),
            "2.comicat.122000.xyz"
        );
        assert_eq!(host_of("https://host:8080/x"), "host");
        assert_eq!(host_of("no-scheme/x"), "no-scheme");

        // 用独一无二的域名，免得和其他测试抢全局表
        let u = "https://dead-test.invalid/rss.xml";
        assert!(!host_is_dead(u), "没失败过不该判死");
        note_connect_fail(u);
        assert!(!host_is_dead(u), "只失败一次不判死（一次抖动不算）");
        note_connect_fail(u);
        assert!(host_is_dead(u), "连续两次连接层失败要判死");
        note_connect_ok(u);
        assert!(!host_is_dead(u), "通了要清零，否则抖动会累积");
    }

    /// ★ mikan 的 `<torrent>` 里还套着 `<pubDate>` / `<contentLength>`：
    /// 必须递归收，否则界面上 mikan 整片没有日期（现版 ElementTree 自动递归）。
    /// 同时 item 自己那个 `<link>` 仍要赢过 `<torrent>` 里的同名 `<link>`。
    #[test]
    fn mikan_nested_torrent_children_are_collected() {
        let xml = r#"<rss xmlns:torrent="https://mikanani.me/0.1/"><channel><item>
<guid isPermaLink="false">番名</guid>
<link>https://mikanime.tv/Home/Episode/abc</link>
<title>【喵萌奶茶屋】某番 - 01</title>
<description>【喵萌奶茶屋】某番 - 01 [7.6GB]</description>
<torrent xmlns="https://mikanime.tv/0.1/"><link>https://mikanime.tv/Home/Episode/abc</link><contentLength>8160437760</contentLength><pubDate>2026-10-17T23:42:00</pubDate></torrent>
<enclosure type="application/x-bittorrent" length="8160437760" url="https://mikanime.tv/Download/20261017/abc.torrent" />
</item></channel></rss>"#;
        let it = &rss_items(xml)[0];
        assert_eq!(
            it["pubDate"],
            "2026-10-17T23:42:00",
            "嵌套在 <torrent> 里的 pubDate 要收上来；keys={:?}",
            it.keys().collect::<Vec<_>>()
        );
        assert_eq!(it["contentLength"], "8160437760");
        assert_eq!(
            it["link"], "https://mikanime.tv/Home/Episode/abc",
            "先到的赢：item 自己的 link 不能被 <torrent> 里的顶掉"
        );
        assert!(
            !it.contains_key("torrent"),
            "只套子元素、没有自身文本的容器不该变成一个键"
        );
        assert_eq!(
            it["@url"],
            "https://mikanime.tv/Download/20261017/abc.torrent"
        );
        assert_eq!(it["@length"], "8160437760");
        assert_eq!(it["description"], "【喵萌奶茶屋】某番 - 01 [7.6GB]");
    }

    /// CDATA 里的整段 HTML 必须留成**文本**（acgnx 的体积就靠它），不能被拆成子元素。
    #[test]
    fn cdata_html_stays_text() {
        let xml = r#"<rss><channel><item>
<description><![CDATA[<p><img src="a.png" /></p><p>体积 | 1.1GB |</p>]]></description>
</item></channel></rss>"#;
        let it = &rss_items(xml)[0];
        let desc = it["description"].as_str().unwrap_or("");
        assert!(
            desc.contains("| 1.1GB |"),
            "CDATA 里的 HTML 要整段留下：{desc:?}"
        );
        assert_eq!(size_in_desc(desc), 1_181_116_006);
        assert!(!it.contains_key("img"), "CDATA 里的裸标签不能被当成子元素");
    }

    #[test]
    fn unescape_basics() {
        assert_eq!(unescape("a&amp;b"), "a&b");
        assert_eq!(unescape("&lt;x&gt;"), "<x>");
        assert_eq!(unescape("&#65;&#x42;"), "AB");
        assert_eq!(unescape("没有实体"), "没有实体");
        // 不是实体的 & 原样保留
        assert_eq!(unescape("a & b"), "a & b");
        // 太长的不是实体
        assert_eq!(unescape("&verylongname;"), "&verylongname;");
    }

    /// '18.9 GiB' / '647.6MB' → 字节；认不出回 0。
    #[test]
    fn sizes() {
        assert_eq!(size_bytes("1.1GB"), 1_181_116_006); // 1.1 * 2^30，截断
        assert_eq!(size_bytes("647.6MB"), 679_057_817); // 647.6 * 2^20，截断
        assert_eq!(size_bytes("1 KiB"), 1024);
        assert_eq!(size_bytes(""), 0);
        assert_eq!(size_bytes("unknown"), 0);
        assert_eq!(size_bytes("  2 GB  "), 2 * (1u64 << 30));
    }

    /// ★ 动漫花园的 btih 是 **base32**，必须转 hex 否则加种失败。
    #[test]
    fn btih_handles_hex_and_base32() {
        // hex 形态
        let h = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(btih_hex(&format!("magnet:?xt=urn:btih:{h}&dn=x")), h);
        assert_eq!(
            btih_hex(&format!("magnet:?xt=urn:btih:{}", h.to_uppercase())),
            h
        );

        // base32 形态：把 20 字节编码成 base32 再解回来
        let raw: Vec<u8> = (0u8..20).collect();
        let b32 = base32_encode(&raw);
        assert_eq!(b32.len(), 32, "20 字节 → 32 个 base32 字符");
        let got = btih_hex(&format!("magnet:?xt=urn:btih:{b32}"));
        let want: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(got, want, "base32 必须转成 hex");

        // 都不像 → 空
        assert_eq!(btih_hex("magnet:?xt=urn:btih:short"), "");
        assert_eq!(btih_hex(""), "");
    }

    fn base32_encode(data: &[u8]) -> String {
        const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        let mut out = String::new();
        let mut bits = 0u32;
        let mut nbits = 0u32;
        for b in data {
            bits = (bits << 8) | *b as u32;
            nbits += 8;
            while nbits >= 5 {
                nbits -= 5;
                out.push(A[((bits >> nbits) & 0x1F) as usize] as char);
            }
        }
        if nbits > 0 {
            out.push(A[((bits << (5 - nbits)) & 0x1F) as usize] as char);
        }
        out
    }

    #[test]
    fn group_extraction() {
        assert_eq!(group_of("【喵萌奶茶屋】某番 - 01"), "喵萌奶茶屋");
        assert_eq!(group_of("[ANi] 某番 - 01"), "ANi");
        assert_eq!(group_of("没有括号的标题"), "");
        assert_eq!(group_of(""), "");
        // 只有开括号没有闭括号
        assert_eq!(group_of("【没有闭合"), "");
    }

    #[test]
    fn hash_extraction() {
        let h = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(
            hash_in_query(&format!("https://v2.uploadbt.com/?r=down&hash={h}")),
            h
        );
        assert_eq!(hash_in_page(&format!("https://x/show-{h}.html")), h);
        assert_eq!(hash_in_query("no hash"), "");
        assert_eq!(hash_in_page("https://x/page"), "");
    }

    /// description 里的 `| 1.1GB |` 是 acgnx 唯一的体积来源。
    #[test]
    fn size_from_description() {
        assert_eq!(size_in_desc("... | 1.1GB | ..."), 1_181_116_006);
        assert_eq!(size_in_desc("没有体积"), 0);
        assert_eq!(size_in_desc(""), 0);
    }

    /// 只有 `<item>` 才算条目；空 channel 不该炸。
    #[test]
    fn empty_and_malformed_rss() {
        assert!(rss_items("").is_empty());
        assert!(rss_items("<rss><channel></channel></rss>").is_empty());
        assert!(rss_items("不是 XML").is_empty());
        // 没有闭合的 item 不该 panic
        let _ = rss_items("<rss><item><title>x");
    }

    #[test]
    fn rss_detection() {
        assert!(looks_like_rss("<?xml?><rss>"));
        assert!(looks_like_rss("<feed xmlns=...>"));
        assert!(!looks_like_rss("<html><body>"));
        assert!(!looks_like_rss(""));
    }
}

#[cfg(test)]
mod perf_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn new_map() -> Mutex<HashMap<i32, Arc<OnceCell<usize>>>> {
        Mutex::new(HashMap::new())
    }

    /// 同 key 并发 8 个调用：fetch 只执行一次，8 个结果一致，调用后表清空。
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn once_shared_dedups_same_key() {
        let map = Arc::new(new_map());
        let calls = Arc::new(AtomicUsize::new(0));
        let mut set = Vec::new();
        for _ in 0..8 {
            let m = map.clone();
            let c = calls.clone();
            set.push(tokio::spawn(async move {
                once_shared(&m, 7i32, || async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    42usize
                })
                .await
            }));
        }
        let mut got = Vec::new();
        for h in set {
            got.push(h.await.unwrap());
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "同 key 并发只应 fetch 一次");
        assert!(got.iter().all(|v| *v == 42), "8 个调用拿到一致结果");
        assert!(map.lock().unwrap().is_empty(), "调用后表应清空无残留");
    }

    /// 不同 key 各自执行（计数 == 2），互不串。
    #[tokio::test]
    async fn once_shared_distinct_keys_each_run() {
        let map = new_map();
        let calls = Arc::new(AtomicUsize::new(0));
        let c = calls.clone();
        let a = once_shared(&map, 1i32, || async move {
            c.fetch_add(1, Ordering::SeqCst);
            10usize
        })
        .await;
        let c = calls.clone();
        let b = once_shared(&map, 2i32, || async move {
            c.fetch_add(1, Ordering::SeqCst);
            20usize
        })
        .await;
        assert_eq!((a, b), (10, 20));
        assert_eq!(calls.load(Ordering::SeqCst), 2, "不同 key 各自执行");
        assert!(map.lock().unwrap().is_empty());
    }

    /// 缓存已存在时直接取用、不进单飞、不出网（复刻 search_resources 的命中短路）。
    #[tokio::test]
    async fn cached_value_skips_singleflight() {
        let cache: HashMap<i32, usize> = [(5i32, 99usize)].into_iter().collect();
        let calls = Arc::new(AtomicUsize::new(0));
        let got = if let Some(v) = cache.get(&5) {
            *v
        } else {
            let c = calls.clone();
            once_shared(&new_map(), 5i32, || async move {
                c.fetch_add(1, Ordering::SeqCst);
                1usize
            })
            .await
        };
        assert_eq!(got, 99);
        assert_eq!(calls.load(Ordering::SeqCst), 0, "缓存命中不应进单飞/出网");
    }
}

