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

/// 常见视频分辨率里的数字（源站把清晰度标签当集号时会出现这些值）。
pub fn is_resolution_number(no: u32) -> bool {
    matches!(
        no,
        240 | 360 | 480 | 540 | 576 | 720 | 1080 | 1440 | 2160 | 4320
    )
}

/// 纯清晰度 / 画质标签（`1080P` / `720P` / `2160P` / `4K` / `HD` / `BD` / `蓝光`…）。
///
/// 这类标签里的数字**不是集号**：`first_u32("1080P")` 会返回 1080，单集 / 剧场版
/// 若照单全收，就会显示成「第 1080 集」。带「第 / 集 / 话 / 回 / 期」或 `EPxx`
/// 的算明确集号，不在此列。
pub fn looks_resolution_label(lbl: &str) -> bool {
    let s = lbl.trim();
    if s.is_empty() {
        return false;
    }
    if s.contains('第')
        || s.contains('集')
        || s.contains('话')
        || s.contains('話')
        || s.contains('回')
        || s.contains('期')
    {
        return false;
    }
    let lower = s.to_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len().saturating_sub(1) {
        if bytes[i] == b'e' && bytes[i + 1] == b'p' {
            let rest = lower[i + 2..].trim_start();
            if rest.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
                return false;
            }
        }
    }
    let core = lower.strip_suffix('p').map(str::trim_end).unwrap_or(lower.as_str());
    if matches!(
        core,
        "2160" | "1440" | "1080" | "720" | "576" | "540" | "480" | "360" | "240" | "4k" | "8k"
    ) {
        return true;
    }
    matches!(
        lower.as_str(),
        "hd" | "fhd" | "uhd" | "hdr" | "bd" | "蓝光" | "藍光" | "超清" | "高清" | "标清" | "正片"
    )
}

/// 归一一条线路的集号：
/// - 纯画质标签里的数字绝不拿来当集号 —— 单集归 1，多集按线路内顺序 `1..n` 兜底；
/// - 单集线路（单集番 / 剧场版）若集号是 0 或分辨率数，归 1；
/// - 其它（含 `SP` / `OVA` 这类无数字特殊集）保持原样，不误伤真集号。
pub fn normalize_line_eps(eps: &mut [Ep]) {
    let n = eps.len();
    if n == 0 {
        return;
    }
    for (i, ep) in eps.iter_mut().enumerate() {
        if looks_resolution_label(&ep.label) {
            ep.no = if n == 1 { 1 } else { (i + 1) as u32 };
        }
    }
    if n == 1 {
        let e = &mut eps[0];
        if e.no == 0 || is_resolution_number(e.no) || looks_resolution_label(&e.label) {
            e.no = 1;
        }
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

/// Single source of truth for online source metadata (shared with Web via `build_web.ps1`).
pub const ONSRC_SITES_JSON: &str = include_str!("../../../../online_seed/onsrc_sites.json");

struct SitesRegistry {
    default_source: &'static str,
    sites: Vec<Site>,
}

#[derive(serde::Deserialize)]
struct RawSitesConfig {
    default_source: String,
    sites: Vec<RawSite>,
}

#[derive(serde::Deserialize)]
struct RawSite {
    id: String,
    label: String,
    icon: String,
    tier: u8,
    order: usize,
    base: String,
    base_cfg: String,
    #[serde(default)]
    api: String,
    gap: f64,
    #[serde(default)]
    insecure_tls: bool,
    ttl_play: u64,
    #[serde(default)]
    vip_lines: Vec<String>,
    #[serde(default)]
    line_priority: Vec<String>,
    #[serde(default)]
    clean_lines: Vec<String>,
    #[serde(default)]
    cover_hosts: Vec<String>,
}

fn leak_str(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

fn leak_strs(v: Vec<String>) -> &'static [&'static str] {
    let boxed: Vec<&'static str> = v.into_iter().map(leak_str).collect();
    Box::leak(boxed.into_boxed_slice())
}

fn registry() -> &'static SitesRegistry {
    static REG: OnceLock<SitesRegistry> = OnceLock::new();
    REG.get_or_init(|| {
        let Ok(mut raw) = serde_json::from_str::<RawSitesConfig>(ONSRC_SITES_JSON) else {
            return SitesRegistry {
                default_source: "",
                sites: Vec::new(),
            };
        };
        raw.sites.sort_by_key(|s| s.order);
        let sites = raw
            .sites
            .into_iter()
            .map(|s| Site {
                id: leak_str(s.id),
                label: leak_str(s.label),
                icon: leak_str(s.icon),
                tier: s.tier,
                base_default: leak_str(s.base),
                base_cfg: leak_str(s.base_cfg),
                api_default: leak_str(s.api),
                gap: s.gap,
                insecure_tls: s.insecure_tls,
                ttl_play: s.ttl_play,
                vip_lines: leak_strs(s.vip_lines),
                line_priority: leak_strs(s.line_priority),
                clean_lines: leak_strs(s.clean_lines),
                cover_hosts: leak_strs(s.cover_hosts),
            })
            .collect();
        SitesRegistry {
            default_source: leak_str(raw.default_source),
            sites,
        }
    })
}

/// Zero-sized handle keeping `SITES.iter()`, `&SITES[0]`, and `for s in sites::SITES` compatible.
#[derive(Copy, Clone)]
pub struct SitesList;

impl std::ops::Deref for SitesList {
    type Target = [Site];

    fn deref(&self) -> &[Site] {
        registry().sites.as_slice()
    }
}

impl IntoIterator for SitesList {
    type Item = &'static Site;
    type IntoIter = std::slice::Iter<'static, Site>;

    fn into_iter(self) -> Self::IntoIter {
        registry().sites.iter()
    }
}

/// 源的优先顺序与站点参数统一从 `desktop/online_seed/onsrc_sites.json` 加载（按 `order` 排序）。
pub static SITES: SitesList = SitesList;

/// 未携带 source 时的默认源，直接派生自 `onsrc_sites.json`。
pub fn default_source() -> &'static str {
    registry().default_source
}

/// 兼容 `.unwrap_or(sites::DEFAULT_SOURCE)` 的静态常量；单测断言与 `default_source()` 一致。
pub const DEFAULT_SOURCE: &str = "girigiri";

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

