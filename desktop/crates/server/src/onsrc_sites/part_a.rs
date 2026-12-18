use super::*;

/// 一个"编译一次"的正则槽。
///
/// ⚠ 不用 `unwrap()` / `expect()`：这两个在非测试代码里是闸门硬禁。
/// 字面量正则写错了也只让**这个函数**返回空，不会把整条播放链路打崩 ——
/// 和 `anime_resources::size_in_desc` 一个口径。
pub(super) struct Rx(pub(super) OnceLock<Option<Regex>>);

impl Rx {
    pub(super) const fn new() -> Self {
        Self(OnceLock::new())
    }

    pub(super) fn get(&self, pat: &str) -> Option<&Regex> {
        self.0.get_or_init(|| Regex::new(pat).ok()).as_ref()
    }

    pub(super) fn caps<'h>(&self, pat: &str, hay: &'h str) -> Option<Captures<'h>> {
        self.get(pat)?.captures(hay)
    }

    pub(super) fn all<'h>(&self, pat: &str, hay: &'h str) -> Vec<Captures<'h>> {
        match self.get(pat) {
            Some(re) => re.captures_iter(hay).collect(),
            None => Vec::new(),
        }
    }

    pub(super) fn sub(&self, pat: &str, hay: &str, rep: &str) -> String {
        match self.get(pat) {
            Some(re) => re.replace_all(hay, rep).to_string(),
            None => hay.to_string(),
        }
    }
}

/// 取前 `n` 个**字符**（不是字节）。Rust 按字节切会切在 CJK 中间直接 panic。
pub(super) fn take_chars(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

/// 搜索结果里的一条。
#[derive(Debug, Clone, Default)]
pub struct SearchItem {
    pub sid: String,
    pub title: String,
    pub cover: String,
    pub year: String,
    pub kind: String,
    pub status: String,
    pub eps: u32,
    pub desc: String,
}

impl SearchItem {
    pub fn to_json(&self, source: &str) -> Value {
        json!({
            "sid": self.sid,
            "title": self.title,
            "cover": self.cover,
            "year": self.year,
            "kind": self.kind,
            "status": self.status,
            "eps": self.eps,
            "desc": self.desc,
            "source": source,
        })
    }
}

/// 一集。
#[derive(Debug, Clone)]
pub struct Ep {
    pub no: u32,
    pub label: String,
}

impl Ep {
    pub fn to_json(&self) -> Value {
        json!({"no": self.no, "label": self.label})
    }
}

/// 一条线路。
#[derive(Debug, Clone)]
pub struct Line {
    /// tab 的 CSS 记号（体检成绩按它累计，别换成线路号）。
    pub key: String,
    pub label: String,
    /// 播放页 URL 里那个线路号 —— **只能从页面读**，不能按 key 猜。
    pub line: u32,
    pub count: usize,
    pub eps: Vec<Ep>,
    /// 疑似加密源（qq / bilibili / xigua）：照样能测，只是不自动优先。
    pub vip: bool,
}

impl Line {
    pub fn to_json(&self) -> Value {
        json!({
            "key": self.key,
            "label": self.label,
            "line": self.line,
            "count": self.count,
            "eps": self.eps.iter().map(Ep::to_json).collect::<Vec<_>>(),
            "vip": self.vip,
        })
    }
}

/// 详情页 → 标题 + 线路 + 可选元数据（简介/年份/类型/状态）。
#[derive(Debug, Clone, Default)]
pub struct Detail {
    pub title: String,
    pub lines: Vec<Line>,
    pub desc: String,
    pub year: String,
    pub kind: String,
    pub status: String,
}

/// 播放页解析出来的直链。
#[derive(Debug, Clone)]
pub struct PlayAddr {
    pub vurl: String,
    pub referer: String,
}

/// 一个在线源的全部"站点侧"参数。
pub struct Site {
    pub id: &'static str,
    pub label: &'static str,
    /// 前端图标路径 —— 源描述只在注册表里定义一次。
    pub icon: &'static str,
    /// 自动转源/侧边栏的固定梯队：数字越小越优先，高梯队只在低梯队全失败后才用。
    pub tier: u8,
    pub base_default: &'static str,
    /// config.json 里换域名的键（站换地址不用发版）。
    pub base_cfg: &'static str,
    /// API 基址（空 = 与 base 相同；girigiri 的搜索/详情在 m3u8 子域）。
    pub api_default: &'static str,
    /// 同 host 最小请求间隔（秒）。age 前面的 WAF 最敏感。
    pub gap: f64,
    /// 站方证书链残缺 → 出网免校验。
    pub insecure_tls: bool,
    /// 直链 TTL（秒）：站方每次会话现发 token。
    pub ttl_play: u64,
    /// 不自动优先的加密线路（tab key）。
    pub vip_lines: &'static [&'static str],
    /// 线路的**固定显示顺序**（用户逐个点名定的，不按历史成绩浮动）。
    pub line_priority: &'static [&'static str],
    /// 抽帧实测画面上没有硬广的线路 —— 排前面。
    pub clean_lines: &'static [&'static str],
    /// 封面落在哪些域名（图片代理按这个放行）。
    pub cover_hosts: &'static [&'static str],
}

/// 源的优先顺序 = 画质优先的顺序
/// girigiri MP4 约 5.4 Mbps → AkiAnime 约 3.7 Mbps → Anime7 约 3.4 Mbps
/// → MX 约 1.0 Mbps → AGE 随线路浮动。**不写死 Anime7 优先。**
pub const SITES: &[Site] = &[
    Site {
        id: "girigiri",
        label: "GiriGiri",
        icon: "/icons/onsrc/girigiri.png",
        tier: 0,
        base_default: "https://ani.girigirilove.com",
        base_cfg: "animeOnsrcBaseGirigiri",
        api_default: "https://m3u8.girigirilove.com",
        gap: 0.35,
        insecure_tls: false,
        ttl_play: 90,
        vip_lines: &[],
        line_priority: &["chs", "cht"],
        clean_lines: &["chs", "cht"],
        cover_hosts: &["girigirilove.com"],
    },
    Site {
        id: "akianime",
        label: "AkiAnime",
        icon: "/icons/onsrc/akianime.png",
        tier: 3,
        base_default: "https://www.akianime.cc",
        base_cfg: "animeOnsrcBaseAki",
        api_default: "",
        gap: 0.5,
        insecure_tls: false,
        ttl_play: 90,
        vip_lines: &[],
        line_priority: &[],
        clean_lines: &[],
        cover_hosts: &["akianime.cc", "rrcdnbf5.com"],
    },
    Site {
        id: "anime7",
        label: "Anime7",
        icon: "/icons/onsrc/anime7.png",
        tier: 1,
        base_default: "https://anime7.top",
        base_cfg: "animeOnsrcBaseAnime7",
        api_default: "",
        gap: 0.35,
        insecure_tls: false,
        ttl_play: 180,
        vip_lines: &[],
        line_priority: &[],
        clean_lines: &["1"],
        cover_hosts: &["b-cdn.net", "anime7.top"],
    },
    Site {
        id: "mxdm",
        label: "MX动漫",
        icon: "/icons/onsrc/mxdm.ico",
        tier: 2,
        base_default: "https://www.dcc3.com",
        base_cfg: "animeOnsrcBaseMx",
        api_default: "",
        gap: 0.5,
        insecure_tls: false,
        ttl_play: 90,
        vip_lines: &[],
        line_priority: &[],
        clean_lines: &[],
        cover_hosts: &["dcc3.com", "yzzyimg.online", "yzzy33-play.vip"],
    },
    Site {
        id: "age",
        label: "AGE",
        icon: "/icons/onsrc/age.ico",
        tier: 1,
        base_default: "https://www.agedm.io",
        base_cfg: "animeOnsrcBase",
        api_default: "",
        gap: 0.7,
        insecure_tls: true,
        ttl_play: 90,
        // 第三方加密源：解析出来是 hex token 不是 m3u8，播放器一秒闪退。
        // xigua（西瓜）的 tab 标签本身是空的，也是它的记号。
        vip_lines: &["xigua", "qq", "bilibili"],
 // 依据 跨五部番实测：非凡 221KB/s·1080p、无尽 185·720p、
        // 计算云 141·608p、暴风 131·无标记；红牛（410 Gone / AES）和凤雏云（DNS 挂）
        // 成功率 0，排最后、靠「测不通就收起」自然隐掉。
        line_priority: &["非凡", "无尽", "计算云", "暴风", "红牛", "凤雏云", "闪电"],
        clean_lines: &["ffm3u8", "hnm3u8", "lzm3u8"],
        cover_hosts: &[".baidu.com"],
    },
];

/// 未携带 source 时的**兼容默认值**，不是主源：`sid` 是源专属的，猜错源就是播错片。
/// 画质优先顺序见上面 `SITES`（girigiri → akianime → anime7 → mxdm → age），两者语义不同。
pub const DEFAULT_SOURCE: &str = "age";

/// Aki 的 sid 是字母数字（`dPDDDE`），其余源是纯数字。
pub(crate) fn sid_ok(site: &Site, s: &str) -> bool {
    if site.id == "akianime" {
        !s.is_empty() && s.len() <= 32 && s.chars().all(|c| c.is_ascii_alphanumeric())
    } else {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
    }
}

/// 只把 URL 里的非 ASCII（中文路径）转成百分号，已有的 `%` 不二次编码。
pub(crate) fn encode_url_path(u: &str) -> String {
    let mut out = String::new();
    for ch in u.chars() {
        if ch.is_ascii() {
            out.push(ch);
        } else {
            let mut buf = [0u8; 4];
            for b in ch.encode_utf8(&mut buf).as_bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

pub fn site(id: &str) -> Option<&'static Site> {
    SITES.iter().find(|s| s.id == id)
}

pub fn source_ids() -> Vec<&'static str> {
    SITES.iter().map(|s| s.id).collect()
}

pub(super) static RX_TAG: Rx = Rx::new();

pub(super) const PAT_TAG: &str = r"<[^>]+>";

pub(super) static RX_META_DESC: Rx = Rx::new();

pub(super) const PAT_META_DESC: &str = r#"(?is)<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']"#;

pub(super) static RX_META_DESC2: Rx = Rx::new();

pub(super) const PAT_META_DESC2: &str = r#"(?is)<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']"#;

pub(super) fn html_meta_desc(html: &str) -> String {
    let raw = RX_META_DESC
        .caps(PAT_META_DESC, html)
        .or_else(|| RX_META_DESC2.caps(PAT_META_DESC2, html))
        .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
        .unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.chars().count() < 12
        || trimmed.contains("在线观看")
        || trimmed.contains("免费观看")
        || trimmed.contains("全集高清")
    {
        return String::new();
    }
    take_chars(trimmed, 220).to_string()
}

/// 去标签 + 还原实体 + trim（任何一家站都用得上）。
pub fn plain(s: &str) -> String {
    let stripped = RX_TAG.sub(PAT_TAG, s, "");
    crate::anime_resources::unescape(&stripped)
        .trim()
        .to_string()
}

/// 卡片切块标记（用 `str::split`，不需要正则）
pub(super) const PAT_CARD: &str = r#"class="card cata_video_item"#;

pub(super) static RX_SID: Rx = Rx::new();

pub(super) const PAT_SID: &str = r"/detail/(\d+)";

pub(super) static RX_CARD_TITLE: Rx = Rx::new();

pub(super) const PAT_CARD_TITLE: &str = r#"(?s)<h5 class="card-title">.*?<a[^>]*>(.*?)</a>"#;

pub(super) static RX_CARD_COVER: Rx = Rx::new();

pub(super) const PAT_CARD_COVER: &str = r#"data-original="([^"]+)""#;

pub(super) static RX_CARD_STATUS: Rx = Rx::new();

pub(super) const PAT_CARD_STATUS: &str = r#"(?s)class="video_play_status[^"]*"[^>]*>(.*?)<"#;

pub(super) static RX_CARD_INFO: Rx = Rx::new();

pub(super) const PAT_CARD_INFO: &str = r#"(?s)class="video_detail_info[^"]*"><span>([^<]*)</span>(.*?)</div>"#;

pub(super) static RX_EPS_IN_STATUS: Rx = Rx::new();

pub(super) const PAT_EPS_IN_STATUS: &str = r"第\s*(\d+)\s*[集话]";

/// AGE 搜索结果页 → 条目。
///
/// ⚠ 用 `card cata_video_item` 切块，不用全页抓 `/detail/`：卡片里标题、封面、
/// 播放状态、简介各有一份，全页抓会把「相关推荐」也扫进来。
pub fn age_parse_search(html: &str) -> Vec<SearchItem> {
    let mut out = Vec::new();
    for chunk in html.split(PAT_CARD).skip(1) {
        // 一张卡不到 6KB，截断是为了别让一个坏页面把后面的卡片全吃进来
        let block = take_chars(chunk, 6000);
        let Some(sid) = RX_SID
            .caps(PAT_SID, block)
            .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
        else {
            continue;
        };
        let Some(title) = RX_CARD_TITLE
            .caps(PAT_CARD_TITLE, block)
            .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
        else {
            continue;
        };
        let info = age_info_map(block);
        let cover = RX_CARD_COVER
            .caps(PAT_CARD_COVER, block)
            .and_then(|c| c.get(1).map(|m| m.as_str().replace("&amp;", "&")))
            .unwrap_or_default();
        let status = RX_CARD_STATUS
            .caps(PAT_CARD_STATUS, block)
            .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
            .unwrap_or_default();
        let eps = RX_EPS_IN_STATUS
            .caps(PAT_EPS_IN_STATUS, &status)
            .and_then(|c| c.get(1).and_then(|m| m.as_str().parse::<u32>().ok()))
            .unwrap_or(0);
        out.push(SearchItem {
            sid,
            title,
            cover,
            status,
            eps,
            year: take_chars(info.get("首播时间").map(String::as_str).unwrap_or(""), 4).to_string(),
            kind: info.get("动画种类").cloned().unwrap_or_default(),
            desc: take_chars(info.get("简介").map(String::as_str).unwrap_or(""), 160).to_string(),
        });
    }
    out
}

/// 视频信息那几行（首播时间 / 动画种类 / 简介…）→ 字典。
pub(super) fn age_info_map(block: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for c in RX_CARD_INFO.all(PAT_CARD_INFO, block) {
        let (Some(k), Some(v)) = (c.get(1), c.get(2)) else {
            continue;
        };
        let key = plain(k.as_str());
        let key = key.trim_end_matches(['：', ':', ' ']).to_string();
        if !key.is_empty() {
            out.insert(key, plain(v.as_str()));
        }
    }
    out
}

pub(super) static RX_TITLE: Rx = Rx::new();

pub(super) const PAT_TITLE: &str = r"(?s)<title>(.*?)</title>";

pub(super) static RX_AGE_TITLE_TAIL: Rx = Rx::new();

pub(super) const PAT_AGE_TITLE_TAIL: &str = r"\s*-\s*AGE动漫\s*$";

pub(super) static RX_NAV: Rx = Rx::new();

pub(super) const PAT_NAV: &str = r##"data-bs-target="#playlist-source-([a-z0-9]+)"[^>]*>([^<]*)<"##;

pub(super) static RX_PANE: Rx = Rx::new();

pub(super) const PAT_PANE: &str = r#"id="playlist-source-([a-z0-9]+)""#;

pub(super) static RX_EP: Rx = Rx::new();

pub(super) const PAT_EP: &str = r#"href="(/play/(\d+)/(\d+)/(\d+))"[^>]*>([^<]*)<"#;

/// AGE 详情页 → 标题 + 线路。
///
/// 线路名在 tab 按钮上（`data-bs-target` 的 key + 按钮文字），集数在各自的
/// tab-pane 里；**href 中间那个数字才是线路号**（key 只是 CSS 记号）。
pub fn age_parse_detail(html: &str) -> Detail {
    let mut title = RX_TITLE
        .caps(PAT_TITLE, html)
        .and_then(|c| c.get(1).map(|m| plain(m.as_str())))
        .unwrap_or_default();
    title = RX_AGE_TITLE_TAIL
        .sub(PAT_AGE_TITLE_TAIL, &title, "")
        .trim()
        .to_string();

    let mut labels: HashMap<String, String> = HashMap::new();
    for c in RX_NAV.all(PAT_NAV, html) {
        let (Some(k), Some(v)) = (c.get(1), c.get(2)) else {
            continue;
        };
        labels
            .entry(k.as_str().to_string())
            .or_insert_with(|| plain(v.as_str()));
    }

    let panes: Vec<(usize, String)> = RX_PANE
        .all(PAT_PANE, html)
        .iter()
        .filter_map(|c| Some((c.get(0)?.start(), c.get(1)?.as_str().to_string())))
        .collect();

    let mut lines = Vec::new();
    for (i, (pos, key)) in panes.iter().enumerate() {
        let end = panes.get(i + 1).map(|(p, _)| *p).unwrap_or(html.len());
        let block = &html[*pos..end];
        let eps_raw = RX_EP.all(PAT_EP, block);
        if eps_raw.is_empty() {
            continue;
        }
        let mut eps = Vec::new();
        for c in &eps_raw {
            let no = c
                .get(4)
                .and_then(|m| m.as_str().parse::<u32>().ok())
                .unwrap_or(0);
            let lab = c.get(5).map(|m| plain(m.as_str())).unwrap_or_default();
            eps.push(Ep {
                no,
                label: if lab.is_empty() {
                    format!("第 {no} 集")
                } else {
                    lab
                },
            });
        }
        let line_no = eps_raw[0]
            .get(3)
            .and_then(|m| m.as_str().parse::<u32>().ok())
            .unwrap_or(0);
        let label = labels
            .get(key)
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| key.clone());
        lines.push(Line {
            key: key.clone(),
            label,
            line: line_no,
            count: eps.len(),
            eps,
            // ★ 不再按名字一刀切掉：名字只是**猜测**，偶尔同名线路真给 m3u8。
            //   标一个 vip 记号，让体检说了算。
            vip: site("age").is_some_and(|s| s.vip_lines.contains(&key.as_str())),
        });
    }
    let info = age_info_map(html);
    let year = take_chars(
        info.get("首播时间").map(String::as_str).unwrap_or(""),
        4,
    )
    .to_string();
    let kind = info.get("动画种类").cloned().unwrap_or_default();
    let status = info
        .get("播放状态")
        .or_else(|| info.get("状态"))
        .cloned()
        .unwrap_or_default();
    let mut desc = take_chars(
        info.get("简介").map(String::as_str).unwrap_or(""),
        220,
    )
    .to_string();
    if desc.is_empty() {
        desc = html_meta_desc(html);
    }
    Detail { title, lines, desc, year, kind, status }
}

pub(super) static RX_IFRAME: Rx = Rx::new();

pub(super) const PAT_IFRAME: &str = r#"<iframe[^>]+id="iframeForVideo"[^>]+src="([^"]+)""#;

pub(super) static RX_VURL: Rx = Rx::new();

