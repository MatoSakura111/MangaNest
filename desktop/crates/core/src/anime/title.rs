//! 统一标题 / 集号 / 季号解析（02 §B 权威实现，PKG-06 契约冻结）。
//!
//! 本模块是**唯一权威**的解析入口：`parse_title` / `episode_of` / `season_normalize`
//! 以及内部字符串清洗。旧的多套解析器（`part_a::season_no` / `anime_danmaku` /
//! `anime_covers` / `anime_fill` / `onsrc_pick`）由后续 PKG-07/25 迁移调用点后物理退役。
//!
//! 设计取舍（相对 §B 原文的明确偏差，均因 08 映射 ID-03/ID-04 的硬性验收要求）：
//! - `base` **保留括号子标题内容**（如 `[Unlimited Blade Works]`），只剥离除季词与标点；
//!   否则 `Fate/stay night` 与其 UBW 剧场版会把副标题截断后撞成同一合并键（ID-04 明确禁止）。
//!   纯展示用的「截断副标题」放在 `clean_title` 字段，`base` 只服务合并键。
//! - `clean_title` 只清洗「字幕组 / 画质 / bgm-N」类括号段，`【推しの子】` 这类作品名本体
//!   与 `[Unlimited Blade Works]` 子标题**不误删**（P10）。
//!
//! 非测试代码禁 `unwrap/expect/panic`；全部退化为 `Option`。

use std::path::Path;
use std::sync::LazyLock as Lazy;

use regex::Regex;

/// 作品类型：`kind` 是**隔离维度**，不同 kind 永不并入同一合并键（movie/ova 与 tv 恒 2 张）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TitleKind {
    Tv,
    Movie,
    OvaSp,
}

/// 统一解析结果（02 §B `ParsedTitle`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedTitle {
    /// 合并键用地基：NFKC+lower，去季词 / edition / 标点空白，**保留子标题括号内容**。
    pub base: String,
    /// 季号 1..=99（Ⅰ–Ⅻ 含小写、中文 1–99、Season N / Sxx / 第N季期）；无则 `None`。
    pub season: Option<u8>,
    /// 集号（缺省 `None`）。
    pub ep_start: Option<u32>,
    pub ep_end: Option<u32>,
    /// 剧场版 / OVA / SP → 非 Tv；否则 Tv。
    pub kind: TitleKind,
    /// 展示用去噪标题（保留 edition，供 UI）。
    pub clean_title: String,
}

static RE_SEASON_CN: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"第\s*([零一二三四五六七八九十百两0-9]+)\s*[季期]").ok());
static RE_SEASON_WORD: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?i)(?:season|クール)\s*0*([0-9]{1,2})").ok());
static RE_EP_SXXE: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?i)s(\d{1,2})[\s._-]*e(\d{1,4})").ok());
static RE_EP_WORD: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?i)(?:ep|episode)\s*0*(\d{1,4})").ok());
static RE_EP_CN: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"第\s*0*(\d{1,4})\s*[话話集]").ok());
static RE_BGM: Lazy<Option<Regex>> = Lazy::new(|| Regex::new(r"(?i)bgm-\d+").ok());
static RE_SXX_REMOVE: Lazy<Option<Regex>> = Lazy::new(|| Regex::new(r"(?i)s\s*0*[0-9]{1,2}").ok());
static RE_QUALITY_TAIL: Lazy<Option<Regex>> = Lazy::new(|| {
    Regex::new(
        r"(?i)(?:[.\s_-]+(?:1080p|720p|2160p|480p|bdrip|web-?dl|webrip|hevc|x265|x264|aac|flac|10bit|ma10p).*)$",
    )
    .ok()
});
/// 尾缀纯集号：分隔符（点/横线/波浪/中点/冒号）后的 1–4 位数字，例如 `某番 - 01`。
/// **必须带非空白分隔符**，避免把 `赛博朋克 2077` 这类作品名里的数字误当集号。
static RE_TRAIL_EP: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"\s*[._\-–—~·:：]\s*\d{1,4}\s*$").ok());
static RE_THE_MOVIE: Lazy<Option<Regex>> =
    Lazy::new(|| Regex::new(r"(?i)\bthe\s+movie\b").ok());

fn is_cjk(c: char) -> bool {
    let u = c as u32;
    (0x3040..=0x30FF).contains(&u)
        || (0x3400..=0x4DBF).contains(&u)
        || (0x4E00..=0x9FFF).contains(&u)
        || (0xF900..=0xFAFF).contains(&u)
        || (0xAC00..=0xD7AF).contains(&u)
}

/// 全角 → 半角 + 小写（NFKC 的常用子集，避免引入额外依赖）。
pub fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        let mapped = if c == '\u{3000}' {
            ' '
        } else if (0xFF01..=0xFF5E).contains(&(c as u32)) {
            char::from_u32(c as u32 - 0xFEE0).unwrap_or(c)
        } else {
            c
        };
        for lc in mapped.to_lowercase() {
            out.push(lc);
        }
    }
    out
}

fn cn_digit(c: char) -> Option<u32> {
    match c {
        '零' => Some(0),
        '一' => Some(1),
        '二' | '两' => Some(2),
        '三' => Some(3),
        '四' => Some(4),
        '五' => Some(5),
        '六' => Some(6),
        '七' => Some(7),
        '八' => Some(8),
        '九' => Some(9),
        _ => None,
    }
}

/// 中文数字（0–99）或纯阿拉伯数字串 → u32。
fn str_to_num(s: &str) -> Option<u32> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    if t.chars().all(|c| c.is_ascii_digit()) {
        return t.parse::<u32>().ok();
    }
    let mut total = 0u32;
    let mut cur = 0u32;
    let mut has = false;
    for c in t.chars() {
        match c {
            '十' => {
                let tens = if cur == 0 { 1 } else { cur };
                total += tens * 10;
                cur = 0;
                has = true;
            }
            '百' => {
                let h = if cur == 0 { 1 } else { cur };
                total += h * 100;
                cur = 0;
                has = true;
            }
            _ => match cn_digit(c) {
                Some(d) => {
                    cur = d;
                    has = true;
                }
                None => return None,
            },
        }
    }
    total += cur;
    if has {
        Some(total)
    } else {
        None
    }
}

fn roman_char_val(c: char) -> Option<u8> {
    let u = c as u32;
    if (0x2160..=0x216B).contains(&u) {
        Some((u - 0x2160 + 1) as u8) // Ⅰ..Ⅻ
    } else if (0x2170..=0x217B).contains(&u) {
        Some((u - 0x2170 + 1) as u8) // ⅰ..ⅻ
    } else {
        None
    }
}

fn ascii_roman_to_u32(t: &str) -> Option<u32> {
    let mut total: i64 = 0;
    let mut prev: i64 = 0;
    for c in t.chars().rev() {
        let v = match c {
            'I' => 1,
            'V' => 5,
            'X' => 10,
            'L' => 50,
            'C' => 100,
            _ => return None,
        } as i64;
        if v < prev {
            total -= v;
        } else {
            total += v;
            prev = v;
        }
    }
    if total > 0 {
        Some(total as u32)
    } else {
        None
    }
}

/// 独立 ASCII 罗马数字 token（长度≥2，避免 I/V/X 与英文代词混淆）。
fn find_ascii_roman(s: &str) -> Option<u8> {
    for tok in s.split(|c: char| !c.is_ascii_alphabetic()) {
        if tok.len() < 2 {
            continue;
        }
        let up = tok.to_ascii_uppercase();
        if !up.chars().all(|c| matches!(c, 'I' | 'V' | 'X' | 'L' | 'C')) {
            continue;
        }
        if let Some(v) = ascii_roman_to_u32(&up) {
            if (2..=99).contains(&v) {
                return Some(v as u8);
            }
        }
    }
    None
}

/// 找 `Sxx` 季号（前后非字母数字边界；`S03E14` 的 S03 也可命中）。
fn find_sxx_season(s: &str) -> Option<u8> {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    let mut i = 0;
    while i < n {
        if chars[i] == 's' || chars[i] == 'S' {
            let prev_ok = i == 0
                || (!chars[i - 1].is_ascii_alphanumeric() && !is_cjk(chars[i - 1]));
            if prev_ok {
                let mut j = i + 1;
                while j < n && chars[j] == ' ' {
                    j += 1;
                }
                let start = j;
                while j < n && chars[j].is_ascii_digit() {
                    j += 1;
                }
                let len = j - start;
                if (1..=2).contains(&len) {
                    let num: String = chars[start..j].iter().collect();
                    if let Ok(v) = num.parse::<u8>() {
                        if (1..=99).contains(&v) {
                            return Some(v);
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

/// 统一季号解析：第N季/期 → Season/クール → Sxx → Ⅰ–Ⅻ → ASCII 罗马。
pub fn season_normalize(s: &str) -> Option<u8> {
    if let Some(re) = RE_SEASON_CN.as_ref() {
        if let Some(c) = re.captures(s) {
            if let Some(v) = c.get(1).and_then(|m| str_to_num(m.as_str())) {
                if (1..=99).contains(&v) {
                    return Some(v as u8);
                }
            }
        }
    }
    if let Some(re) = RE_SEASON_WORD.as_ref() {
        if let Some(c) = re.captures(s) {
            if let Some(v) = c.get(1).and_then(|m| m.as_str().parse::<u8>().ok()) {
                if (1..=99).contains(&v) {
                    return Some(v);
                }
            }
        }
    }
    if let Some(v) = find_sxx_season(s) {
        return Some(v);
    }
    if let Some(v) = s.chars().find_map(roman_char_val) {
        if v > 0 {
            return Some(v);
        }
    }
    find_ascii_roman(s)
}

/// 数字段 `chars[start..end]`（值 `v`）是否属于画质 / 分辨率 / 编码 / 年份等噪音，绝不能当集号。
///
/// 供本模块 `bare_ep` 与旧 `part_a::bare_ep` 共用，避免两套解析口径分叉。覆盖：
/// `1080p`/`4K`/`8K`、`1920x1080`/`1280x720` 宽高、`x264`/`h265`（含 `H.264`）编码、
/// `10bit` 位深、`[1080]` 方括号裸分辨率、`.1080.` 点分隔裸分辨率、`2016` 年份。
/// 单纯空格/横线分隔的 `1080` 不当画质（那更可能是 `海贼王 - 1080` 这类集号）。
pub(crate) fn is_quality_run(chars: &[char], start: usize, end: usize, v: u32) -> bool {
    let len = end.saturating_sub(start);
    let prev = if start == 0 { None } else { chars.get(start - 1).copied() };
    let prev2 = if start >= 2 { chars.get(start - 2).copied() } else { None };
    let next = chars.get(end).copied();
    // 编码器 x264 / h265（允许中间夹一个分隔符，如 H.264）
    if matches!(v, 264 | 265) {
        if matches!(prev, Some('x' | 'X' | 'h' | 'H')) {
            return true;
        }
        if matches!(prev, Some('.' | '_' | '-')) && matches!(prev2, Some('x' | 'X' | 'h' | 'H')) {
            return true;
        }
    }
    // 年份（1900–2099）几乎不可能是集号
    if len == 4 && (1900..=2099).contains(&v) {
        return true;
    }
    // WxH 宽高：本段是宽（后随 x/X + 数字）或高（前有 x/X + 数字）
    if matches!(next, Some('x' | 'X')) && chars.get(end + 1).is_some_and(|c| c.is_ascii_digit()) {
        return true;
    }
    if matches!(prev, Some('x' | 'X')) && matches!(prev2, Some(c) if c.is_ascii_digit()) {
        return true;
    }
    // p/k/i/f 分辨率 / 帧率 / 编码规格
    if matches!(next, Some('p' | 'P' | 'k' | 'K' | 'i' | 'I' | 'f' | 'F')) {
        if matches!(
            v,
            240 | 360 | 480 | 540 | 720 | 1080 | 1440 | 2160 | 4320 | 4 | 8 | 10 | 12 | 16
                | 24 | 30 | 48 | 60 | 120 | 264 | 265
        ) {
            return true;
        }
    }
    // 位深 8bit / 10bit / 12bit
    if matches!(next, Some('b' | 'B')) && matches!(v, 8 | 10 | 12) {
        return true;
    }
    // 独立分辨率数字：只在「方括号包着」或「点/下划线夹着」时才算画质。
    // 不用「空格/横线分隔」一刀切，避免把 `海贼王 - 1080`（第 1080 集）误当分辨率。
    if matches!(v, 480 | 540 | 720 | 1080 | 1440 | 2160 | 4320) {
        let bracket = matches!(prev, Some('[' | '【')) && matches!(next, Some(']' | '】'));
        let dot_delim =
            matches!(prev, Some('.' | '_')) && (next.is_none() || matches!(next, Some('.' | '_')));
        if bracket || dot_delim {
            return true;
        }
    }
    false
}

fn preceded_by_season_word(chars: &[char], start: usize) -> bool {
    let mut j = start;
    while j > 0 && chars[j - 1] == ' ' {
        j -= 1;
    }
    let end = j;
    while j > 0 && chars[j - 1].is_ascii_alphabetic() {
        j -= 1;
    }
    let tok: String = chars[j..end].iter().collect();
    tok.eq_ignore_ascii_case("season")
}

/// 该数字是否处于「第 N 季 / 第 N 期」语境（前后紧邻 第 / 季|期，跳过空格）。
fn is_cn_season_context(chars: &[char], start: usize, end: usize) -> bool {
    let mut a = start;
    while a > 0 && chars[a - 1] == ' ' {
        a -= 1;
    }
    if a == 0 || chars[a - 1] != '第' {
        return false;
    }
    let mut b = end;
    while b < chars.len() && chars[b] == ' ' {
        b += 1;
    }
    b < chars.len() && (chars[b] == '季' || chars[b] == '期')
}

/// 该数字是否是 `Sxx` 季号（紧跟在词界后的 `s`/`S` 之后，如 `S03`）。
fn is_sxx_context(chars: &[char], start: usize) -> bool {
    if start == 0 {
        return false;
    }
    let c = chars[start - 1];
    if c != 's' && c != 'S' {
        return false;
    }
    if start == 1 {
        return true;
    }
    let p = chars[start - 2];
    !p.is_ascii_alphanumeric() && !is_cjk(p)
}

fn is_season_run(
    chars: &[char],
    start: usize,
    season: u32,
    v: u32,
    runs: &[(usize, usize, u32)],
    idx: usize,
) -> bool {
    if season != 0 && v == season && runs.iter().skip(idx + 1).any(|&(_, _, v2)| v2 != v) {
        return true;
    }
    preceded_by_season_word(chars, start)
}

/// 名字里最后一个独立数字（排除季号上下文 / 分辨率画质 token）。
fn bare_ep(stem: &str, season: u32) -> Option<u32> {
    let chars: Vec<char> = stem.chars().collect();
    let n = chars.len();
    let mut runs: Vec<(usize, usize, u32)> = Vec::new();
    let mut i = 0;
    while i < n {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < n && chars[i].is_ascii_digit() {
                i += 1;
            }
            if i - start <= 4 {
                let num: String = chars[start..i].iter().collect();
                if let Ok(v) = num.parse::<u32>() {
                    runs.push((start, i, v));
                }
            }
        } else {
            i += 1;
        }
    }
    let mut kept: Vec<u32> = Vec::new();
    for (idx, &(start, end, v)) in runs.iter().enumerate() {
        if is_quality_run(&chars, start, end, v) {
            continue;
        }
        if is_cn_season_context(&chars, start, end) || is_sxx_context(&chars, start) {
            continue;
        }
        if is_season_run(&chars, start, season, v, &runs, idx) {
            continue;
        }
        kept.push(v);
    }
    kept.last().copied()
}

/// 统一集号解析：(季, 集)。① SxxExx ② EP/Episode 与 第N话/集/話 ③ bare_ep。
pub fn episode_of(s: &str) -> (u32, u32) {
    let season = season_normalize(s).unwrap_or(0) as u32;
    let stem = Path::new(s)
        .file_stem()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|| s.to_string());
    if let Some(re) = RE_EP_SXXE.as_ref() {
        if let Some(c) = re.captures(&stem) {
            let se = c.get(1).and_then(|m| m.as_str().parse::<u32>().ok()).unwrap_or(0);
            let ep = c.get(2).and_then(|m| m.as_str().parse::<u32>().ok()).unwrap_or(0);
            return (se, ep);
        }
    }
    if let Some(re) = RE_EP_WORD.as_ref() {
        if let Some(c) = re.captures(&stem) {
            if let Some(ep) = c.get(1).and_then(|m| m.as_str().parse::<u32>().ok()) {
                return (season, ep);
            }
        }
    }
    if let Some(re) = RE_EP_CN.as_ref() {
        if let Some(c) = re.captures(&stem) {
            if let Some(ep) = c.get(1).and_then(|m| m.as_str().parse::<u32>().ok()) {
                return (season, ep);
            }
        }
    }
    (season, bare_ep(&stem, season).unwrap_or(0))
}

/// 画质 / 编码 / 版本 / 常见字幕组 token（整词精确匹配，大小写不敏感）。
const NOISE_TOKENS: &[&str] = &[
    "1080p", "720p", "2160p", "480p", "540p", "1440p", "4k", "8k", "uhd", "hdr", "hdr10",
    "dv", "hevc", "avc", "x264", "x265", "h264", "h265", "aac", "flac", "opus", "ac3", "dts",
    "truehd", "10bit", "8bit", "12bit", "hi10p", "ma10p", "bluray", "bdrip", "bd", "web",
    "webdl", "webrip", "dl", "remux", "av1", "gb", "gbk", "big5", "chs", "cht", "v2", "v3",
    "v4", "ani", "baha", "lolihouse", "kitaujisub", "horriblesubs", "commie", "ohys", "judas",
    "asw", "subsplease", "erairaws", "cbm", "sallysubs", "underwater", "moozzi2",
];
/// 只要出现即判为字幕组发布的强信号词（整词，不做子串匹配，避免误伤 `[Subaru]`/`Webster`）。
const NOISE_GROUP_WORDS: &[&str] = &["raws", "subs", "sub"];
/// 中文/日文字幕组、语言、压制类提示（出现即噪音，且不会与作品名冲突）。
const NOISE_CJK_HINTS: &[&str] = &[
    "字幕", "汉化", "漢化", "翻译", "翻譯", "压制", "壓制", "简体", "簡體", "繁体", "繁體",
    "简繁", "簡繁", "双语", "雙語", "中字", "外挂", "外掛", "生肉", "熟肉", "合集", "修正",
    "招募",
];

/// 括号段是否噪音：**精确白名单**（画质/编码/字幕组），绝不因「短 ASCII」一刀切，
/// 以免误删 `[GATE]`/`[K]`/`[Subaru]`/`[UBW]` 等作品名或副标题括号。
fn bracket_is_noise(inner: &str) -> bool {
    let t = inner.trim();
    if t.is_empty() {
        return true;
    }
    // 纯数字（集号 / 画质裸数字）：[04]、[1080]
    if t.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    if let Some(re) = RE_BGM.as_ref() {
        if re.is_match(&t.to_lowercase()) {
            return true;
        }
    }
    if NOISE_CJK_HINTS.iter().any(|h| t.contains(*h)) {
        return true;
    }
    let low = normalize(t);
    let tokens: Vec<&str> = low
        .split(|c: char| !c.is_alphanumeric())
        .filter(|x| !x.is_empty())
        .collect();
    if tokens.is_empty() {
        return true;
    }
    if tokens.iter().all(|tk| NOISE_TOKENS.contains(tk)) {
        return true;
    }
    tokens.iter().any(|tk| NOISE_GROUP_WORDS.contains(tk))
}

/// 括号开符 → 对应闭符（`[]` / `【】` / `()` / `（）`）。
fn bracket_close(c: char) -> Option<char> {
    match c {
        '[' => Some(']'),
        '【' => Some('】'),
        '(' => Some(')'),
        '（' => Some('）'),
        _ => None,
    }
}

/// 清洗标题：只删噪音括号段与画质尾巴，保留 `【推しの子】`、`[GATE]` 与 `[Unlimited Blade Works]`。
pub fn clean_title(folder: &str) -> String {
    let chars: Vec<char> = folder.chars().collect();
    let n = chars.len();
    let mut out = String::new();
    let mut i = 0;
    while i < n {
        let c = chars[i];
        if let Some(close) = bracket_close(c) {
            let limit = (i + 40).min(n.saturating_sub(1));
            let mut found = None;
            let mut k = i + 1;
            while k <= limit && k < n {
                if chars[k] == close {
                    found = Some(k);
                    break;
                }
                k += 1;
            }
            if let Some(j) = found {
                let inner: String = chars[i + 1..j].iter().collect();
                if bracket_is_noise(&inner) {
                    out.push(' ');
                } else {
                    out.push(c);
                    out.push_str(&inner);
                    out.push(close);
                }
                i = j + 1;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    let s = match RE_QUALITY_TAIL.as_ref() {
        Some(re) => re.replace(&out, "").to_string(),
        None => out,
    };
    let mut res = String::new();
    let mut last_space = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !last_space {
                res.push(' ');
            }
            last_space = true;
        } else {
            res.push(ch);
            last_space = false;
        }
    }
    let trimmed = res
        .trim_matches(|c: char| c == ' ' || c == '.' || c == '_' || c == '-' || c == '·')
        .to_string();
    if trimmed.is_empty() {
        folder.to_string()
    } else {
        trimmed
    }
}

fn remove_ascii_roman_tokens(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    let mut out = String::new();
    let mut i = 0;
    while i < n {
        if chars[i].is_ascii_alphabetic() {
            let start = i;
            while i < n && chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            let tok: String = chars[start..i].iter().collect();
            let up = tok.to_ascii_uppercase();
            let is_roman = tok.len() >= 2 && up.chars().all(|c| matches!(c, 'I' | 'V' | 'X' | 'L' | 'C'));
            let val = if is_roman { ascii_roman_to_u32(&up) } else { None };
            match val {
                Some(x) if (2..=99).contains(&x) => out.push(' '),
                _ => out.push_str(&tok),
            }
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// 去掉季词/季号（第N季期 / Season N / クール / Sxx / Ⅰ–Ⅻ / ASCII 罗马），保留其余。
pub fn strip_season_words(s: &str) -> String {
    let mut out = s.to_string();
    if let Some(re) = RE_SEASON_CN.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    if let Some(re) = RE_SEASON_WORD.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    if let Some(re) = RE_SXX_REMOVE.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    let no_roman: String = out.chars().filter(|&c| roman_char_val(c).is_none()).collect();
    remove_ascii_roman_tokens(&no_roman)
}

/// 合并键用地基：lower + 只保留字母数字与 CJK（含假名），去标点空白。
pub fn normalize_key(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn detect_kind(s: &str) -> TitleKind {
    let n = normalize(s);
    if n.contains("剧场版")
        || n.contains("劇場版")
        || n.contains("电影")
        || n.contains("電影")
        || n.contains("the movie")
    {
        return TitleKind::Movie;
    }
    let toks: Vec<String> = n
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect();
    if toks.iter().any(|t| t == "ova" || t == "oad" || t == "sp")
        || n.contains("特别篇")
        || n.contains("特別篇")
        || n.contains("番外篇")
    {
        return TitleKind::OvaSp;
    }
    TitleKind::Tv
}

/// 尾部独立数字当季号（base 足够长、且全串只此一处数字、非 season/ep 上下文）。
fn tail_digit_season(s: &str) -> Option<u8> {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    let mut end = n;
    while end > 0 && chars[end - 1].is_whitespace() {
        end -= 1;
    }
    let mut j = end;
    while j > 0 && chars[j - 1].is_ascii_digit() {
        j -= 1;
    }
    if j == end || end - j > 2 {
        return None;
    }
    let before: String = chars[..j].iter().collect();
    if before.chars().any(|c| c.is_ascii_digit()) {
        return None;
    }
    let base_len = before.chars().filter(|c| c.is_alphanumeric()).count();
    if base_len < 2 {
        return None;
    }
    let low = before.to_lowercase();
    if low.trim_end().ends_with("season")
        || low.trim_end().ends_with("ep")
        || low.trim_end().ends_with("episode")
    {
        return None;
    }
    let digits: String = chars[j..end].iter().collect();
    digits
        .parse::<u8>()
        .ok()
        .filter(|v| (1..=99).contains(v))
}

/// 去掉 edition / kind 词（剧场版/劇場版/the movie/OVA/OAD/SP/TV），
/// 使 `X 剧场版` 与 `剧场版 X` 的地基一致（kind 仍由 `detect_kind` 单独承载隔离）。
fn strip_kind_words(s: &str) -> String {
    let mut out = s.replace("剧场版", " ").replace("劇場版", " ");
    if let Some(re) = RE_THE_MOVIE.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    let chars: Vec<char> = out.chars().collect();
    let n = chars.len();
    let mut res = String::new();
    let mut i = 0;
    while i < n {
        if chars[i].is_ascii_alphabetic() {
            let start = i;
            while i < n && chars[i].is_ascii_alphabetic() {
                i += 1;
            }
            let tok: String = chars[start..i].iter().collect();
            match tok.to_ascii_lowercase().as_str() {
                "ova" | "oad" | "sp" | "tv" => res.push(' '),
                _ => res.push_str(&tok),
            }
        } else {
            res.push(chars[i]);
            i += 1;
        }
    }
    res
}

/// 去掉明确集号：SxxExx / EP·Episode N / 第N话·集·話 / 尾缀「分隔符+数字」。
fn strip_episode_tokens(s: &str) -> String {
    let mut out = s.to_string();
    if let Some(re) = RE_EP_SXXE.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    if let Some(re) = RE_EP_WORD.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    if let Some(re) = RE_EP_CN.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    if let Some(re) = RE_TRAIL_EP.as_ref() {
        out = re.replace_all(&out, " ").to_string();
    }
    out
}

/// 去掉末尾独立数字（用于 `tail_digit_season` 认出的季号，避免季号残留在 base）。
fn strip_trailing_number(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut end = chars.len();
    while end > 0 && chars[end - 1].is_whitespace() {
        end -= 1;
    }
    let mut j = end;
    while j > 0 && chars[j - 1].is_ascii_digit() {
        j -= 1;
    }
    if j == end {
        return s.to_string();
    }
    let mut cut = j;
    while cut > 0 && chars[cut - 1].is_whitespace() {
        cut -= 1;
    }
    chars[..cut].iter().collect()
}

/// 统一标题解析（季/集/类型/地基/展示名一次搞定）。
pub fn parse_title(s: &str) -> ParsedTitle {
    let kind = detect_kind(s);
    let sn = season_normalize(s);
    // 尾部「分隔符+数字」是明确集号（如 `- 01`）时，不再把该数字当尾部季号。
    let trail_ep = RE_TRAIL_EP.as_ref().map_or(false, |re| re.is_match(s));
    let tail = if trail_ep { None } else { tail_digit_season(s) };
    let season = sn.or_else(|| tail);
    let used_tail = sn.is_none() && season.is_some();
    let (_, ep) = episode_of(s);
    let (ep_start, ep_end) = if ep > 0 { (Some(ep), Some(ep)) } else { (None, None) };
    let clean_title = clean_title(s);
    let no_kind = strip_kind_words(&clean_title);
    let no_ep = strip_episode_tokens(&no_kind);
    let mut base_src = strip_season_words(&no_ep);
    if used_tail {
        base_src = strip_trailing_number(&base_src);
    }
    let base = normalize_key(&base_src);
    ParsedTitle {
        base,
        season,
        ep_start,
        ep_end,
        kind,
        clean_title,
    }
}
